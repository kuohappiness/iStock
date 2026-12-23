// 裝置上的到價提醒（docs/tasks/first-release-batch1.md 第 4 段 4d）：設定、判斷與推播都在伺服器，這裡只放一份看得到的清單。
// - 開 App、重新連上、從背景切回來時用 GET /api/alerts 拿全部提醒、最近 7 天的紀錄與改用快照的那幾檔；之後照推來的
//   alert.change、alert.event、alert.mode 更新。拿的期間又收到的推送記下來，回應到了之後再照順序套一次（推送比回應新）；
//   同時只拿一份，拿的途中又被叫就等這一份回來再拿一次。
// - 指令（設定、修改、刪除）帶 op_id 經 WebSocket 送，💡 10 秒沒回當成沒回應。沒回應之後再送一模一樣的指令，用同一個
//   op_id 與 alertId 重送：伺服器照 op_id 只做一次、照第一次的結果回，不會設出兩條（審查 M3）。
// - 「還沒看過的」：這台最後看過的紀錄編號存在裝置上；比它新的觸發、判斷不了、沒補查到，App 上方顯示標記（4d 第 3 點）。
import type { Alert, AlertAccess, AlertChange, AlertCommand, AlertCommandResult, AlertEvent, AlertsResponse, InstrumentId, TradingDay } from '@istock/sdk';

export const SEEN_STORE = 'istock.alerts.seen';
/** 💡 指令送出去之後等多久算沒回應（毫秒）。 */
export const ALERT_REPLY_MS = 10_000;

export interface AlertStoreDeps {
  fetch(): Promise<AlertsResponse>;
  /** 送出去了回 true（沒連上回 false）。 */
  send(opId: string, command: AlertCommand): boolean;
  /** 自己換日的市場（有夜盤的）這一檔現在的交易日；跟著主要市場的是 undefined。 */
  ownDay?(instrument: InstrumentId): TradingDay | undefined;
  /** 伺服器另外還跑別的市場：沒寫商品的紀錄看不出是哪個市場的。 */
  othersRun?(): boolean;
}

/** 主程式接上的（設提醒的視窗、這台有沒有開通知）。 */
export interface AlertHooks {
  openEditor(instrument: InstrumentId, alertId?: string, price?: number): void;
  pushEnabled(): Promise<boolean | undefined>;
}

type LoadState = 'loading' | 'ready' | 'failed';

export class AlertStore implements AlertAccess {
  readonly #deps: AlertStoreDeps;
  #alerts: Alert[] = [];
  #events: AlertEvent[] = [];
  #snapshotMode: ReadonlySet<InstrumentId> = new Set();
  #tradingDay: TradingDay | undefined;
  #state: LoadState = 'loading';
  /** 拿清單的途中收到的推送：回應到了之後照順序再套一次。 */
  #during: (() => void)[] | undefined;
  #loading: Promise<void> | undefined;
  #again = false;
  /** 第一次拿到清單之前推來的紀錄：這台沒看過，不算進「之前的當成看過」。 */
  readonly #pushedEarly = new Set<number>();
  /** 上一個沒回應的指令：一模一樣的再送一次時用同一個 op_id。 */
  #unanswered: { key: string; opId: string; command: AlertCommand } | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #pending = new Map<string, (result: AlertCommandResult) => void>();
  hooks: AlertHooks | undefined;

  constructor(deps: AlertStoreDeps) {
    this.#deps = deps;
  }

  state(): LoadState { return this.#state; }

  /** 拿一份清單。拿的途中又被叫：等這一份回來，再拿一次（兩個回應不會互相蓋掉）。 */
  load(): Promise<void> {
    if (this.#loading) { this.#again = true; return this.#loading; }
    const run = async () => {
      try {
        do {
          this.#again = false;
          // 這一份失敗了、但途中又被叫過：照樣再拿一次（排著的那一次不因為前一次失敗就不見；PR #234 獨立查核 5）
          try { await this.#fetchOnce(); } catch (error) { if (!this.#again) throw error; }
        } while (this.#again);
      } finally {
        this.#loading = undefined;
      }
    };
    this.#loading = run();
    return this.#loading;
  }

  async #fetchOnce(): Promise<void> {
    const during: (() => void)[] = [];
    this.#during = during;
    let res: AlertsResponse;
    try {
      res = await this.#deps.fetch();
    } catch (error) {
      if (this.#state !== 'ready') { this.#state = 'failed'; this.#emit(); }
      throw error;
    } finally {
      this.#during = undefined;
    }
    const first = this.#state !== 'ready';
    this.#alerts = res.alerts;
    this.#events = res.events;
    this.#snapshotMode = new Set(res.snapshotMode);
    this.#tradingDay = res.tradingDay ?? this.#tradingDay;
    // 這台第一次拿到清單：之前的紀錄當成看過了（剛配對的裝置不會一打開就有一堆舊的標記）。在這之前推來的不算在裡面。
    if (first && readSeen() === undefined) writeSeen(res.events.reduce((m, e) => (this.#pushedEarly.has(e.id) ? m : Math.max(m, e.id)), 0));
    for (const replay of during) replay();
    this.#state = 'ready';
    this.#emit();
  }

  /** 伺服器推來的。 */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  applyChange(change: AlertChange): void {
    this.#during?.push(() => this.#change(change));
    this.#change(change);
    this.#emit();
  }

  #change(change: AlertChange): void {
    const deleted = new Set(change.deleted);
    const byId = new Map(this.#alerts.map((a) => [a.id, a]));
    for (const id of deleted) byId.delete(id);
    // 同一條的舊版本（revision 比手上的小）不蓋掉新的：推送與重拿的回應可能交錯。新的一條排在最後（伺服器的順序是建立的先後）。
    for (const a of change.alerts) {
      if (deleted.has(a.id)) continue;
      const before = byId.get(a.id);
      if (!before || before.revision <= a.revision) byId.set(a.id, a);
    }
    this.#alerts = [...byId.values()];
  }

  applyEvent(event: AlertEvent): void {
    if (this.#state !== 'ready') this.#pushedEarly.add(event.id);
    this.#during?.push(() => this.#event(event));
    this.#event(event);
    this.#emit();
  }

  #event(event: AlertEvent): void {
    // 推播的狀態變了（待送 → 已送）會再推一次同一筆：換掉，不重複。
    const index = this.#events.findIndex((e) => e.id === event.id);
    if (index >= 0) this.#events = this.#events.map((e, i) => (i === index ? event : e));
    else this.#events = [event, ...this.#events].sort((a, b) => b.id - a.id);
    // 別的市場的交易日由資料中心管，不能拿來推主要市場的今天
    const elsewhere = event.instrument ? this.#deps.ownDay?.(event.instrument) !== undefined : this.#deps.othersRun?.() === true;
    if (!elsewhere && (this.#tradingDay === undefined || event.tradingDay > this.#tradingDay)) this.#tradingDay = event.tradingDay;
  }

  applyMode(snapshotMode: readonly InstrumentId[]): void {
    const set: ReadonlySet<InstrumentId> = new Set(snapshotMode);
    this.#during?.push(() => { this.#snapshotMode = set; });
    this.#snapshotMode = set;
    this.#emit();
  }

  /** 主要市場換日了。 */
  setTradingDay(day: TradingDay): void {
    // 清單正在拿的：那一份可能是換日之前的，回來之後再換一次，不蓋回昨天
    this.#during?.push(() => { if (this.#tradingDay === undefined || day > this.#tradingDay) this.#tradingDay = day; });
    if (this.#tradingDay !== undefined && day <= this.#tradingDay) return;
    this.#tradingDay = day;
    this.#emit();
  }

  /** 自己換日的市場換了日：畫面重畫（ownDay 變了）。 */
  ownDayChanged(): void { this.#emit(); }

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
  tradingDay(instrument?: InstrumentId): TradingDay | undefined {
    return (instrument === undefined ? undefined : this.#deps.ownDay?.(instrument)) ?? this.#tradingDay;
  }

  command(command: AlertCommand): Promise<AlertCommandResult> {
    const key = JSON.stringify(command);
    const retry = this.#unanswered?.key === key ? this.#unanswered : undefined;
    this.#unanswered = undefined;
    const opId = retry?.opId ?? crypto.randomUUID();
    const filled: AlertCommand = retry?.command ?? (command.op === 'create' && !command.alertId ? { ...command, alertId: crypto.randomUUID() } : command);
    return new Promise((resolve) => {
      if (!this.#deps.send(opId, filled)) {
        // 沒送出去：下一次一模一樣的也還是同一個（說不定前一次其實到了、只是回應掉了）。
        if (retry) this.#unanswered = retry;
        resolve({ ok: false, code: 'offline' });
        return;
      }
      const timer = setTimeout(() => {
        this.#pending.delete(opId);
        this.#unanswered = { key, opId, command: filled };
        resolve({ ok: false, code: 'noReply' });
      }, ALERT_REPLY_MS);
      this.#pending.set(opId, (r) => {
        clearTimeout(timer);
        // 成功的先放進手上的清單（推送的 alert.change 也會到，同一條照 revision 取新的）。
        if (r.ok && r.alert) this.applyChange({ alerts: [r.alert], deleted: [] });
        if (r.ok && filled.op === 'delete') this.applyChange({ alerts: [], deleted: [filled.alertId] });
        resolve(r);
      });
    });
  }

  openEditor(instrument: InstrumentId, alertId?: string, price?: number): void { this.hooks?.openEditor(instrument, alertId, price); }
  pushEnabled(): Promise<boolean | undefined> { return this.hooks?.pushEnabled() ?? Promise.resolve(undefined); }

  // ---- 還沒看過的 ----

  /** 比最後看過的新的觸發、判斷不了、沒補查到。 */
  unseen(): AlertEvent[] {
    const seen = readSeen() ?? Infinity;
    return this.#events.filter((e) => e.id > seen);
  }

  /** 提醒面板打開了：手上的紀錄（面板列出最近 7 天的全部）都算看過。 */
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
