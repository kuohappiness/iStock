// 裝置上的到價提醒（docs/tasks/first-release-batch1.md 第 4 段 4d）：設定、判斷與推播都在伺服器，這裡只放一份看得到的清單。
// - 開 App、重新連上時用 GET /api/alerts 拿全部提醒、最近 7 天的紀錄與改用快照的那幾檔；之後照推來的 alert.change、alert.event、
//   alert.mode 更新。拿的期間又收到推送的話，這一份可能比較舊：丟掉再拿（最多 3 次，和自選股同一個做法）。
// - 指令（設定、修改、刪除）帶 op_id 經 WebSocket 送，💡 10 秒沒回當成沒回應（伺服器照 op_id 只做一次，重送安全）。
// - 「還沒看過的」：這台最後看過的紀錄編號存在裝置上；比它新的觸發、判斷不了、沒補查到，App 上方顯示標記（4d 第 3 點）。
import type { Alert, AlertAccess, AlertChange, AlertCommand, AlertCommandResult, AlertEvent, AlertsResponse, InstrumentId, TradingDay } from '@istock/sdk';

export const SEEN_STORE = 'istock.alerts.seen';
/** 💡 指令送出去之後等多久算沒回應（毫秒）。 */
export const ALERT_REPLY_MS = 10_000;

export interface AlertStoreDeps {
  fetch(): Promise<AlertsResponse>;
  /** 送出去了回 true（沒連上回 false）。 */
  send(opId: string, command: AlertCommand): boolean;
}

/** 主程式接上的（設提醒的視窗、這台有沒有開通知）。 */
export interface AlertHooks {
  openEditor(instrument: InstrumentId, alertId?: string): void;
  pushEnabled(): Promise<boolean | undefined>;
}

export class AlertStore implements AlertAccess {
  readonly #deps: AlertStoreDeps;
  #alerts: Alert[] = [];
  #events: AlertEvent[] = [];
  #snapshotMode: ReadonlySet<InstrumentId> = new Set();
  #tradingDay: TradingDay | undefined;
  #loaded = false;
  #pushes = 0;
  readonly #listeners = new Set<() => void>();
  readonly #pending = new Map<string, (result: AlertCommandResult) => void>();
  hooks: AlertHooks | undefined;

  constructor(deps: AlertStoreDeps) {
    this.#deps = deps;
  }

  /** 拿到過一份了沒有（還沒拿到時面板寫「載入中」）。 */
  get loaded(): boolean { return this.#loaded; }

  async load(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const seen = this.#pushes;
      const res = await this.#deps.fetch();
      if (seen !== this.#pushes && attempt < 2) continue;
      this.#alerts = res.alerts;
      this.#events = res.events;
      this.#snapshotMode = new Set(res.snapshotMode);
      this.#tradingDay = res.tradingDay ?? this.#tradingDay;
      // 這台第一次拿到清單：之前的紀錄當成看過了（剛配對的裝置不會一打開就有一堆舊的標記）。
      if (!this.#loaded && readSeen() === undefined) writeSeen(this.#maxEventId());
      this.#loaded = true;
      this.#emit();
      return;
    }
  }

  /** 伺服器推來的。 */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  applyChange(change: AlertChange): void {
    this.#pushes++;
    const deleted = new Set(change.deleted);
    const byId = new Map(change.alerts.map((a) => [a.id, a]));
    const next = this.#alerts.flatMap((a) => (deleted.has(a.id) ? [] : [byId.get(a.id) ?? a]));
    const known = new Set(next.map((a) => a.id));
    for (const a of change.alerts) if (!known.has(a.id) && !deleted.has(a.id)) next.push(a);
    // 同一條的舊版本（revision 比手上的小）不蓋掉新的：推送與重拿的回應可能交錯。
    this.#alerts = next.map((a) => {
      const before = this.#alerts.find((b) => b.id === a.id);
      return before && before.revision > a.revision ? before : a;
    });
    this.#emit();
  }

  applyEvent(event: AlertEvent): void {
    this.#pushes++;
    // 推播的狀態變了（待送 → 已送）會再推一次同一筆：換掉，不重複。
    const index = this.#events.findIndex((e) => e.id === event.id);
    if (index >= 0) this.#events[index] = event;
    else this.#events = [event, ...this.#events].sort((a, b) => b.id - a.id);
    if (this.#tradingDay === undefined || event.tradingDay > this.#tradingDay) this.#tradingDay = event.tradingDay;
    this.#emit();
  }

  applyMode(snapshotMode: readonly InstrumentId[]): void {
    this.#snapshotMode = new Set(snapshotMode);
    this.#emit();
  }

  setTradingDay(day: TradingDay): void {
    if (this.#tradingDay !== undefined && day <= this.#tradingDay) return;
    this.#tradingDay = day;
    this.#emit();
  }

  applyResult(opId: string | null, result: AlertCommandResult): void {
    if (opId === null) return;
    const done = this.#pending.get(opId);
    this.#pending.delete(opId);
    done?.(result);
  }

  // ---- AlertAccess ----

  list(): readonly Alert[] { return this.#alerts; }
  events(): readonly AlertEvent[] { return this.#events; }
  snapshotMode(): ReadonlySet<InstrumentId> { return this.#snapshotMode; }
  tradingDay(): TradingDay | undefined { return this.#tradingDay; }

  command(command: AlertCommand): Promise<AlertCommandResult> {
    const opId = crypto.randomUUID();
    const filled: AlertCommand = command.op === 'create' && !command.alertId ? { ...command, alertId: crypto.randomUUID() } : command;
    return new Promise((resolve) => {
      if (!this.#deps.send(opId, filled)) { resolve({ ok: false, code: 'offline' }); return; }
      const timer = setTimeout(() => { this.#pending.delete(opId); resolve({ ok: false, code: 'noReply' }); }, ALERT_REPLY_MS);
      this.#pending.set(opId, (r) => {
        clearTimeout(timer);
        // 成功的先放進手上的清單（推送的 alert.change 也會到，同一條照 revision 取新的）。
        if (r.ok && r.alert) this.applyChange({ alerts: [r.alert], deleted: [] });
        if (r.ok && filled.op === 'delete') this.applyChange({ alerts: [], deleted: [filled.alertId] });
        resolve(r);
      });
    });
  }

  openEditor(instrument: InstrumentId, alertId?: string): void { this.hooks?.openEditor(instrument, alertId); }
  pushEnabled(): Promise<boolean | undefined> { return this.hooks?.pushEnabled() ?? Promise.resolve(undefined); }

  // ---- 還沒看過的 ----

  /** 比最後看過的新的觸發、判斷不了、沒補查到。 */
  unseen(): AlertEvent[] {
    const seen = readSeen() ?? Infinity;
    return this.#events.filter((e) => e.id > seen);
  }

  markSeen(): void {
    writeSeen(Math.max(readSeen() ?? 0, this.#maxEventId()));
    this.#emit();
  }

  #maxEventId(): number { return this.#events.reduce((m, e) => Math.max(m, e.id), 0); }

  #emit(): void {
    for (const fn of this.#listeners) {
      try { fn(); } catch (error) { console.error('提醒的畫面更新失敗', error); }
    }
  }
}

function readSeen(): number | undefined {
  try {
    const raw = localStorage.getItem(SEEN_STORE);
    const n = raw === null ? NaN : Number(raw);
    return Number.isSafeInteger(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

function writeSeen(id: number): void {
  try { localStorage.setItem(SEEN_STORE, String(id)); } catch { /* 下次打開再算 */ }
}
