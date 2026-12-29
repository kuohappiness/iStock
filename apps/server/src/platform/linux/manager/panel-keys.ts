// 控制面板的配對與鑰匙（docs/tasks/linux-host.md 3.3〈和面板配對〉）。和裝置的配對分開：這裡的鑰匙開不了伺服器，裝置的 cookie 也開不了這裡。
// - 配對碼只在主機的終端機產生（./istock panel）：5 分鐘、一次、輸錯 5 次作廢。
// - 鑰匙是 32 個隨機位元組，只在配對那一次交給面板；這裡只存 SHA-256。撤銷就從檔裡拿掉。
// - 只用代號和日期分辨，不收名稱：會印在終端機，不能帶人名。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createPairingCodes } from '../../../net/pairing-code.ts';
import { parseObject, writeAtomic } from './files.ts';

const CODE_TTL_MS = 5 * 60_000;
/** 平常一兩個；滿了要先撤銷。 */
export const PANELS_MAX = 20;

/** 時間都是 epoch 毫秒。lastSeenAt 一天只記一次。 */
export interface PanelInfo { id: string; createdAt: number; lastSeenAt: number }
interface PanelRecord extends PanelInfo { hash: string }

export interface PanelKeys {
  newCode(): string;
  /** 配對碼不對、過期是 undefined。 */
  pair(code: unknown): { id: string; key: string } | undefined;
  /** 鑰匙對的那一個面板。 */
  find(key: string): PanelInfo | undefined;
  list(): PanelInfo[];
  /** 撤銷一個，或 'all'；回撤銷了幾個。當下就失效。 */
  revoke(which: string): number;
  onRevoke(listener: () => void): void;
}

const hashOf = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');
const sameHash = (a: string, b: string) => timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isRecord = (value: unknown): value is PanelRecord => {
  const { id, hash, createdAt, lastSeenAt } = (value ?? {}) as Partial<PanelRecord>;
  return typeof id === 'string' && /^[0-9a-f]{12}$/.test(id) && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash) && isTime(createdAt) && isTime(lastSeenAt);
};

export interface PanelKeysOptions {
  file: string;
  log(text: string): void;
  now?: () => number;
  /** 只往前走的時間（毫秒），算配對碼的期限用：剛開機時系統的時鐘會跳。 */
  tick?: () => number;
}

export function createPanelKeys({ file, log, now = Date.now, tick = () => performance.now() }: PanelKeysOptions): PanelKeys {
  const codes = createPairingCodes({ now: tick, ttl: CODE_TTL_MS });
  let text: string | undefined;
  try { text = readFileSync(file, 'utf8'); } catch { /* 還沒配對過 */ }
  const saved = parseObject(text)?.panels;
  let panels = Array.isArray(saved) ? saved.filter(isRecord) : [];
  if (text !== undefined && (!Array.isArray(saved) || panels.length !== saved.length)) log('記著面板鑰匙的檔有讀不懂的地方，那些面板要重新配對');
  const listeners: (() => void)[] = [];
  /** 手上的和檔裡的不一樣（上次存不進去）。 */
  let unsaved = false;
  const save = (next: PanelRecord[]) => { unsaved = true; writeAtomic(file, JSON.stringify({ panels: next })); unsaved = false; };
  const info = ({ id, createdAt, lastSeenAt }: PanelRecord): PanelInfo => ({ id, createdAt, lastSeenAt });

  return {
    newCode() {
      if (panels.length >= PANELS_MAX) throw new Error(`已經有 ${PANELS_MAX} 個面板：先用 ./istock revoke-panel 撤銷不用的`);
      return codes.create().code;
    },
    pair(input) {
      const used = codes.use(input);
      if (!used.ok) {
        // 沒有配對碼時不記：外面一直試也不會把記錄灌滿。
        if (used.reason !== 'none') log(`面板：配對碼${used.reason === 'expired' ? '過期了' : '不對'}`);
        return undefined;
      }
      const key = randomBytes(32).toString('base64url');
      const at = now();
      const record: PanelRecord = { id: randomBytes(6).toString('hex'), hash: hashOf(key), createdAt: at, lastSeenAt: at };
      const next = [...panels, record];
      try { save(next); } catch (error) { unsaved = false; throw error; }
      panels = next;
      log(`面板：配對好了，代號 ${record.id}`);
      return { id: record.id, key };
    },
    find(key) {
      const hash = hashOf(key);
      const record = panels.find((one) => sameHash(one.hash, hash));
      if (!record) return undefined;
      const at = now();
      if (Math.abs(at - record.lastSeenAt) >= 24 * 3_600_000) {
        record.lastSeenAt = at;
        // 只是給人看的，記不進去不擋。
        try { save(panels); } catch { /* 空間滿了 */ }
      }
      return info(record);
    },
    list: () => panels.map(info),
    revoke(which) {
      const next = which === 'all' ? [] : panels.filter(({ id }) => id !== which);
      const count = panels.length - next.length;
      // 還沒用掉的配對碼也作廢：可能就是要擋的那個人拿到的。
      if (which === 'all') codes.clear();
      if (!count && !unsaved) return 0;
      // 先失效再存：存不進去的話會丟錯，照樣已經擋下，但重開之後又有效。
      panels = next;
      for (const listener of listeners) listener();
      try { save(next); } catch { throw new Error('已經擋下，但是存不進去：主機重開之後又會有效。空出一些空間再撤銷一次'); }
      return count;
    },
    onRevoke(listener) { listeners.push(listener); },
  };
}
