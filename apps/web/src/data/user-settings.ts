// 裝置上的跟著人走的設定（docs/tasks/ma-lines.md 3.8）：正本在伺服器，這裡放一份看得到的，並存一份在裝置上（開 App 時先用，不等網路）。
// - 開 App、重新連上時用 GET /api/settings 拿整份（load）；之後照推來的 setting.change 更新（applyChange）。
// - 新舊照版本（伺服器每改一次加 1）：推來的比手上的舊就不套；整份比推來的舊時，推來的新增與刪除都留著（刪除記下版本，不讓舊的整份蓋回去）。
// - 自己改的（set）馬上生效、經 WebSocket 送出去；結果回來之前以自己的為準（別台更早的改動不蓋掉），被拒絕就換回伺服器上的。
//   沒連上時先記著，每次連上（resend）把還沒有結果的全部再送一次（連線看起來還在、其實已經斷了時送出去的會丟，重送一樣的值不會錯：後到的算數）。
//   還沒有結果就關掉 App 的，那一筆不留（💡 設定，不是交易資料）。
// - 伺服器的設定換了身分（epoch，從升級前的備份還原、重新升級），或同一個身分的版本倒退（從之後的備份還原）時，
//   丟掉裝置上存的那份，照伺服器的（load 回 true，呼叫的人再拿一次整份，補上倒退那段時間推來、被丟掉的）。
import type { DeviceMessage, UserSettingChange, UserSettingResult, UserSettings } from '@istock/sdk';

export const USER_SETTINGS_STORE = 'istock.usersettings';

type Put = Extract<DeviceMessage, { type: 'setting.put' }>;
interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }

export interface UserSettingsDeps {
  /** 送出去了回 true（沒連上回 false）。 */
  send(message: Put): boolean;
  storage?: StorageLike | undefined;
  /** 這個鍵存不存在裝置上（沒給是都存）；不存的只放記憶體、每次從伺服器拿，之前存過的開 App 時清掉。 */
  keepLocal?: ((key: string) => boolean) | undefined;
}

interface Item { value: unknown; revision: number }

export class UserSettingsStore {
  readonly #deps: UserSettingsDeps;
  /** 伺服器上的（照版本）。 */
  #items = new Map<string, Item>();
  /** 推來的刪除：鍵 → 版本（比它舊的整份不能把它加回來）。 */
  #deleted = new Map<string, number>();
  #revision = 0;
  /** 這份設定是伺服器上哪一份的（UserSettings.epoch）；還沒拿到是 undefined。 */
  #epoch: string | undefined;
  /** 自己改了、結果還沒回來的：鍵 → 最後一次送的。 */
  readonly #pending = new Map<string, { opId: string; value: unknown; sent: boolean }>();
  readonly #listeners = new Map<string, Set<() => void>>();
  #seq = 0;
  #markLoaded!: () => void;
  /** 第一次拿到伺服器的整份（load）之後 resolve。 */
  readonly loaded = new Promise<void>((resolve) => { this.#markLoaded = resolve; });

  constructor(deps: UserSettingsDeps) {
    this.#deps = deps;
    try {
      const raw: unknown = JSON.parse(deps.storage?.getItem(USER_SETTINGS_STORE) ?? 'null');
      const r = raw as Partial<UserSettings> | null;
      if (r && typeof r === 'object' && typeof r.revision === 'number' && Array.isArray(r.items)) {
        this.#revision = r.revision;
        if (typeof r.epoch === 'string') this.#epoch = r.epoch;
        let dropped = false;
        for (const x of r.items) {
          if (!x || typeof x.key !== 'string' || typeof x.revision !== 'number') continue;
          if (deps.keepLocal && !deps.keepLocal(x.key)) { dropped = true; continue; }
          this.#items.set(x.key, { value: x.value, revision: x.revision });
        }
        // 之前存過、現在不該存在裝置上的：寫回一份沒有它們的
        if (dropped) this.#save();
      }
    } catch { /* 存的壞了：當沒有，等伺服器的整份 */ }
  }

  /** 一筆的值（自己改了還沒回來的以自己的為準）；沒有是 undefined。 */
  get(key: string): unknown {
    const p = this.#pending.get(key);
    if (p) return p.value === null ? undefined : p.value;
    return this.#items.get(key)?.value;
  }

  onChange(key: string, listener: () => void): () => void {
    let set = this.#listeners.get(key);
    if (!set) { set = new Set(); this.#listeners.set(key, set); }
    set.add(listener);
    return () => { set.delete(listener); };
  }

  /** 改一筆；undefined 是刪掉。 */
  set(key: string, value: unknown): void {
    const before = this.get(key);
    const opId = `s${Date.now().toString(36)}-${++this.#seq}`;
    // 存一份複本：模組之後改它傳進來的物件，不會改到要送、要存的值
    const v = value === undefined ? null : structuredClone(value);
    const sent = this.#deps.send({ type: 'setting.put', opId, key, value: v });
    this.#pending.set(key, { opId, value: v, sent });
    if (!same(before, this.get(key))) this.#notify(key);
  }

  /** 連上之後：還沒有結果的全部再送（上一條連線送出去的可能沒到）。 */
  resend(): void {
    for (const [key, p] of this.#pending) p.sent = this.#deps.send({ type: 'setting.put', opId: p.opId, key, value: p.value });
  }

  /** 手上看過的最大版本（開始拿整份之前記下，交給 load 判斷伺服器有沒有倒退）。 */
  get revision(): number { return this.#revision; }

  /**
   * 伺服器的整份。knownBefore 是開始拿之前的 revision：整份比它舊，表示伺服器倒退了（從備份還原），
   * 不是「拿的途中又有新的推來」。換了一份或倒退時丟掉手上的、照這份，回 true（要再拿一次）。
   */
  load(snapshot: UserSettings, knownBefore?: number): boolean {
    const before = new Map([...this.#keys()].map((k) => [k, this.get(k)]));
    const replaced = (this.#epoch !== undefined && snapshot.epoch !== this.#epoch) || (knownBefore !== undefined && snapshot.revision < knownBefore);
    if (replaced) {
      // 伺服器換了一份或倒退：之前存的、記下的刪除都不算數，版本從這份重新數
      this.#items = new Map();
      this.#deleted.clear();
      this.#revision = 0;
    }
    this.#epoch = snapshot.epoch;
    const next = new Map<string, Item>();
    for (const x of snapshot.items) {
      const gone = this.#deleted.get(x.key);
      if (gone !== undefined && gone > x.revision) continue;
      next.set(x.key, { value: x.value, revision: x.revision });
    }
    // 比整份新、推來的那幾筆留著
    for (const [key, item] of this.#items) if (item.revision > snapshot.revision && (next.get(key)?.revision ?? -1) < item.revision) next.set(key, item);
    this.#items = next;
    this.#revision = Math.max(this.#revision, snapshot.revision);
    this.#save();
    this.#markLoaded();
    for (const key of new Set([...before.keys(), ...this.#keys()])) if (!same(before.get(key), this.get(key))) this.#notify(key);
    return replaced;
  }

  /** 推來的一筆（任何一台改的，包括自己）。 */
  applyChange(change: UserSettingChange): void {
    const before = this.get(change.key);
    this.#apply(change);
    if (!same(before, this.get(change.key))) this.#notify(change.key);
  }

  #apply(change: UserSettingChange): void {
    const known = Math.max(this.#items.get(change.key)?.revision ?? -1, this.#deleted.get(change.key) ?? -1);
    if (change.revision <= known) return;
    if (change.value === null) { this.#items.delete(change.key); this.#deleted.set(change.key, change.revision); }
    else { this.#items.set(change.key, { value: change.value, revision: change.revision }); this.#deleted.delete(change.key); }
    this.#revision = Math.max(this.#revision, change.revision);
    this.#save();
  }

  /** 自己送的那一筆的結果。 */
  result(opId: string | null, result: UserSettingResult): void {
    const entry = [...this.#pending].find(([, p]) => p.opId === opId);
    if (!entry) return;
    const [key, p] = entry;
    const before = this.get(key);
    this.#pending.delete(key);
    if (result.ok) this.#apply({ key, value: p.value, revision: result.revision });
    if (!same(before, this.get(key))) this.#notify(key);
  }

  #keys(): Set<string> { return new Set([...this.#items.keys(), ...this.#pending.keys()]); }

  #notify(key: string): void {
    for (const fn of this.#listeners.get(key) ?? []) {
      try { fn(); } catch (error) { console.error('設定的通知失敗', key, error); }
    }
  }

  #save(): void {
    try {
      const keep = this.#deps.keepLocal;
      const items = [...this.#items].filter(([key]) => !keep || keep(key)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, x]) => ({ key, value: x.value, revision: x.revision }));
      this.#deps.storage?.setItem(USER_SETTINGS_STORE, JSON.stringify({ epoch: this.#epoch, revision: this.#revision, items }));
    } catch { /* 存不了也照常 */ }
  }
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
