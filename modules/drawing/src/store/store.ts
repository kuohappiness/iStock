// 裝置上的線（docs/tasks/drawing.md 第 2 段第 6 點、docs/plans/drawing.md 第 7 節）：正本在伺服器，這裡放一份看得到的，並存一份在裝置上。
// - 開 App 先用裝置上存的（不等網路）；每次連上（connected）先把還沒有結果的指令全部再送，再用 GET /api/drawings 拿全部的線，之後照推來的變動更新。
// - 自己改的馬上生效（樂觀）：先存進裝置、再送伺服器；沒連上時排隊（存在裝置上，關掉 App 也還在），連上再照順序送
//   （排隊的還沒送出去之前、或連線斷了還有沒結果的，新的指令也只排隊，不插隊；主程式斷線叫 disconnected()）。
//   結果回來之前畫面以自己的為準；被拒絕就換回伺服器上的，並告訴畫面原因（onReject）。
// - 伺服器出錯（internal，單次寫入失敗）：那一筆留著，之後新下的只排隊；等送出去的都有了結果、隔一段時間（retryMs）整批照順序重送
//   （畫線第 4 段，backlog「internal 之後的順序」）。同一條線之後的指令成功了，前面等著重送的就不送（舊的不蓋掉新的）；
//   之後的被拒絕了（例如建立失敗、修改就找不到那條線），也留著跟在後面重送，不換回伺服器的。
// - 給畫面的線是凍結的（Object.freeze）：畫面改不到存檔裡的那一份；要改就複製一份再 update()。
// - 新舊照每條線的版本（伺服器每改一次加 1，刪除、救回也算）：推來的、整份裡的比手上的舊就不套。
//   整份裡沒有、手上有的線：最後改它的整份版本比這份新就留著（拿整份的途中又推來的），不然就是在別台刪掉了。
// - 伺服器換了一份（epoch 換了：從備份還原、重新升級），或同一份的版本倒退：丟掉手上的、照伺服器的（load 回 true，再拿一次）。
// - 不用線的格式檢查篩：讀不懂的線（之後的版本、不認得的 kind）照樣存著、不刪、不送刪除；畫的時候才篩（第 4 段）。
//   拒收不等於刪除（backlog 技術債，畫線第 1 段留給第 2 段的那一列）。只有缺了編號、商品或版本、沒辦法追蹤的才不收。
// - 線的文字、在哪幾檔畫了線是個人的資料：這裡不寫 console，錯誤也不帶線的內容。
import type { DeletedDrawingsResponse, Drawing, DrawingChange, DrawingCommand, DrawingCommandMessage, DrawingCommandReject, DrawingRejectCode, DrawingResult, DrawingsResponse, InstrumentId } from '@istock/sdk';

export type { DrawingCommandMessage } from '@istock/sdk';

/** 和伺服器之間：送指令、拿全部的線、拿最近刪除的線。由主程式接上 WebSocket 與 HTTP（第 4 段）。 */
export interface DrawingTransport {
  /**
   * 送出去了回 true（沒連上回 false）。
   * 約定（主程式接線時照做，第 4 段）：連線斷了叫 store.disconnected()；連線能送的同一個同步區段裡叫 store.connected()，
   * 不要隔著 await。這樣上一條連線送出去、其實沒到的指令，才會比重連後新下的先送。
   */
  send(message: DrawingCommandMessage): boolean;
  fetchAll(): Promise<DrawingsResponse>;
  fetchDeleted(): Promise<DeletedDrawingsResponse>;
}

/** 裝置上的存檔（IndexedDB，見 idb.ts；測試用記憶體的）。整份一起存：1,000 條線約一兩百 KB，只在改線時寫。 */
export interface DrawingPersistence {
  load(): Promise<unknown>;
  save(state: SavedDrawings): Promise<void>;
}

interface Entry { drawing: Drawing; seq: number }
interface Tomb { revision: number; seq: number; instrument: InstrumentId }
interface Pending {
  opId: string;
  command: DrawingCommand;
  sent: boolean;
  /** 救回的線（畫面先顯示）。 */
  view?: Drawing | undefined;
  /** 伺服器出錯（或前面同一條線的在等重送）：等重送。 */
  retry?: boolean;
}

/** 存在裝置上的樣子（format 1）。 */
export interface SavedDrawings {
  format: 1;
  epoch?: string | undefined;
  revision: number;
  lines: Entry[];
  gone: [string, Tomb][];
  pending: { opId: string; command: DrawingCommand; view?: Drawing | undefined }[];
}

/** 被拒絕的指令（畫面提示用）：做的是什麼、哪一條、原因。 */
export interface DrawingReject {
  op: DrawingCommand['op'];
  id: string;
  instrument: InstrumentId | undefined;
  code: DrawingCommandReject;
  check?: DrawingRejectCode | undefined;
}

export interface DrawingStoreDeps {
  transport: DrawingTransport;
  persistence?: DrawingPersistence | undefined;
  /** 裝置的時鐘（epoch 微秒）：新線的 updatedAt（伺服器會重填）。 */
  now?: () => number;
  /** 產生編號（測試換成固定的）。 */
  newId?: () => string;
  /** 伺服器出錯（internal）之後隔多久整批重送（毫秒，💡 3 秒）。 */
  retryMs?: number;
}

/**
 * 短的字串共用一份（畫線第 7 段：1,000 條線的記憶體）：從裝置的存檔（IndexedDB）或網路讀回來的每條線，'annotation'、'raw'、'solid'、
 * 種類、顏色、商品代號都各是一份新的字串（1,000 條量到 1.05 → 0.96 MB）。只收 24 字以內的；線的文字、編號（32 字）不收。最多記 2,000 種，滿了就不再收（刪掉的線的字串留著，最多約 0.1 MB）。
 */
const shared = new Map<string, string>();
const SHARE_MAX_LENGTH = 24;
const SHARE_MAX_COUNT = 2_000;
const share = (text: string): string => {
  if (text.length > SHARE_MAX_LENGTH) return text;
  const known = shared.get(text);
  if (known !== undefined) return known;
  if (shared.size < SHARE_MAX_COUNT) shared.set(text, text);
  return text;
};

/** 整條線凍結（含錨點、樣式、週期的陣列）：給畫面的那一份改不到存檔。凍結之前把短的字串換成共用的那一份（文字註記的內容不換）。 */
export function freezeDrawing<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const v = record[key];
    if (typeof v === 'string') { if (key !== 'text' && key !== 'id') record[key] = share(v); } else freezeDrawing(v);
  }
  return Object.freeze(value);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** 追蹤得了的線：有編號、商品、版本。其他欄位不看（讀不懂的也收）。 */
const trackable = (value: unknown): value is Drawing =>
  isRecord(value) && typeof value.id === 'string' && typeof value.instrument === 'string' && Number.isSafeInteger(value.revision) && (value.revision as number) >= 0;
const isSeq = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * 裝置產生的編號：32 個十六進位字（線的編號要 8～64 字，英數、_、-）。用 getRandomValues：randomUUID 只在 https 與 localhost 有，
 * 用區網的 http 打開時沒有（畫線第 4 段）。
 */
export const newDrawingId = (): string => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

export class DrawingStore {
  readonly #deps: DrawingStoreDeps;
  /** 伺服器上的（照版本）。 */
  #lines = new Map<string, Entry>();
  /** 刪掉的：編號 → 刪掉時的版本（比它舊的推播、整份不能把它加回來）。 */
  #gone = new Map<string, Tomb>();
  #revision = 0;
  #epoch: string | undefined;
  /** 自己改了、結果還沒回來的指令（照送出的順序）。 */
  readonly #pending = new Map<string, Pending>();
  /** 每檔現在看得到的線（算過的；有變動時清掉那一檔）。 */
  readonly #views = new Map<InstrumentId, readonly Drawing[]>();
  #batchDepth = 0;
  #batchTouched = new Set<InstrumentId>();
  #batchPersist = false;
  readonly #listeners = new Set<(instruments: ReadonlySet<InstrumentId>) => void>();
  readonly #rejectListeners = new Set<(reject: DrawingReject) => void>();
  /** 套用過的整份裡最新的版本（同一份伺服器）：比它舊的整份晚到就不套。 */
  #snapshotRevision = -1;
  #saving: Promise<void> | undefined;
  #saveAgain = false;
  /** 有排隊、還沒送出去的（沒連上時改的）：之後的指令也只排隊，連上時照順序送。 */
  #queued = false;
  /** 伺服器出錯之後的重送：計時中、時間到了（等送出去的都有結果再送）。 */
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #retryDue = false;

  private constructor(deps: DrawingStoreDeps) { this.#deps = deps; }

  /** 開一份：先讀裝置上存的（讀不懂、讀不到就當沒有，等伺服器的整份）。 */
  static async open(deps: DrawingStoreDeps): Promise<DrawingStore> {
    const store = new DrawingStore(deps);
    let saved: unknown;
    try { saved = await deps.persistence?.load(); } catch { saved = undefined; }
    store.#restore(saved);
    return store;
  }

  /** 手上看過的最大整份版本。 */
  get revision(): number { return this.#revision; }
  /** 還沒有結果的指令有幾個（離線排隊的也算）。 */
  get pendingCount(): number { return this.#pending.size; }

  /** 一檔現在看得到的線（自己改了還沒回來的以自己的為準）。讀不懂的線也在裡面：畫的人自己用 checkDrawing 篩。 */
  list(instrument: InstrumentId): readonly Drawing[] {
    let view = this.#views.get(instrument);
    if (!view) {
      const map = new Map<string, Drawing>();
      for (const [id, entry] of this.#lines) if (entry.drawing.instrument === instrument) map.set(id, entry.drawing);
      for (const p of this.#pending.values()) {
        const c = p.command;
        if (c.op === 'create' || c.op === 'update') { if (c.drawing.instrument === instrument) map.set(c.drawing.id, c.drawing); }
        else if (c.op === 'delete') map.delete(c.id);
        else if (p.view && p.view.instrument === instrument) map.set(c.id, p.view);
      }
      view = Object.freeze([...map.values()]);
      this.#views.set(instrument, view);
    }
    return view;
  }

  /** 一條看得到的線（沒有是 undefined）。 */
  get(id: string): Drawing | undefined {
    const instrument = this.#instrumentOf(id);
    return instrument === undefined ? undefined : this.list(instrument).find((d) => d.id === id);
  }

  onChange(listener: (instruments: ReadonlySet<InstrumentId>) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /**
   * 一次改很多條（鎖定全部、刪除全部、它們的上一步）：fn 裡的變動做完才通知一次，畫面只重擺一次（畫線第 5 段，獨立查核：500 條逐條通知卡 4 秒）。
   */
  batch<T>(fn: () => T): T {
    this.#batchDepth++;
    try { return fn(); } finally {
      if (--this.#batchDepth === 0) {
        const touched = this.#batchTouched;
        const persist = this.#batchPersist;
        this.#batchTouched = new Set();
        this.#batchPersist = false;
        this.#changed(touched, persist);
      }
    }
  }

  onReject(listener: (reject: DrawingReject) => void): () => void {
    this.#rejectListeners.add(listener);
    return () => { this.#rejectListeners.delete(listener); };
  }

  /** 畫一條新的（編號用 newDrawingId）。回傳指令的編號。 */
  create(drawing: Drawing): string {
    const copy = freezeDrawing({ ...structuredClone(drawing), revision: 0, updatedAt: this.#now() } as Drawing);
    return this.#command({ op: 'create', drawing: copy }, copy.instrument);
  }

  /** 改一條（整條換掉；不能換商品）。看不到那一條時回 undefined、什麼都不送。 */
  update(drawing: Drawing): string | undefined {
    const current = this.get(drawing.id);
    if (!current || current.instrument !== drawing.instrument) return undefined;
    const copy = freezeDrawing({ ...structuredClone(drawing), revision: current.revision, updatedAt: this.#now() } as Drawing);
    return this.#command({ op: 'update', drawing: copy }, copy.instrument);
  }

  /** 刪一條（伺服器保留 30 天）。看不到那一條時回 undefined。 */
  remove(id: string): string | undefined {
    const instrument = this.#instrumentOf(id);
    if (instrument === undefined || !this.list(instrument).some((d) => d.id === id)) return undefined;
    return this.#command({ op: 'delete', id }, instrument);
  }

  /**
   * 救回一條最近刪除的（recentlyDeleted 拿到的那一份，畫面先顯示）。那一條其實還看得到（別台已經救回、或沒刪成）時什麼都不送、
   * 回 undefined：不拿刪除時的舊內容蓋掉畫面上的（backlog「救回一條其實還活著的線」）。
   */
  restore(entry: { drawing: Drawing }): string | undefined {
    if (!trackable(entry.drawing)) return undefined;
    if (this.get(entry.drawing.id)) return undefined;
    return this.#command({ op: 'restore', id: entry.drawing.id }, entry.drawing.instrument, freezeDrawing(structuredClone(entry.drawing)));
  }

  /** 最近 30 天刪掉的線（新刪的在前）：要連得上伺服器。 */
  async recentlyDeleted(): Promise<DeletedDrawingsResponse['drawings']> {
    const response = await this.#deps.transport.fetchDeleted();
    return Array.isArray(response?.drawings) ? response.drawings.filter((x) => isRecord(x) && trackable(x.drawing)) : [];
  }

  /** 連線斷了：還沒有結果的可能沒到，之後新下的指令先排隊，等 connected() 照順序一起送（獨立查核第 2 輪 R2-1）。 */
  disconnected(): void {
    this.#queued = this.#pending.size > 0;
  }

  /**
   * 連上之後：還沒有結果的全部再送（上一條連線送出去的可能沒到，重送的伺服器不做兩次），再拿全部的線。
   * 回傳整份有沒有拿到：拿不到時主程式還連著就隔一段時間叫 refresh() 再拿（畫線第 4 段，backlog「整份那一次失敗」）。
   */
  async connected(): Promise<boolean> {
    this.resend();
    return await this.refresh();
  }

  /** 再拿一次全部的線（不重送）。回傳有沒有拿到。 */
  async refresh(): Promise<boolean> {
    const knownBefore = this.#revision;
    let snapshot: DrawingsResponse;
    try { snapshot = await this.#deps.transport.fetchAll(); } catch { return false; /* 連不上：照用手上的 */ }
    // 兩次 connected() 交錯：比已經套用過的那一份舊（同一份伺服器、不是倒退）就不套（獨立查核第 2 輪 R2-2）
    if (isRecord(snapshot) && snapshot.epoch === this.#epoch && isSeq(snapshot.revision)
      && snapshot.revision >= knownBefore && snapshot.revision < this.#snapshotRevision) return true;
    if (this.load(snapshot, knownBefore)) {
      try { this.load(await this.#deps.transport.fetchAll()); } catch { return false; /* 再試 */ }
    }
    return true;
  }

  /** 還沒有結果的全部再送一次（照原本的順序、原本的編號）。 */
  resend(): void {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryDue = false;
    let all = true;
    for (const p of this.#pending.values()) {
      p.sent = this.#deps.transport.send({ type: 'drawing.command', opId: p.opId, command: p.command });
      if (p.sent) p.retry = false;
      all &&= p.sent;
    }
    this.#queued = !all;
  }

  /**
   * 伺服器的整份。knownBefore 是開始拿之前的 revision：整份比它舊，表示伺服器倒退了（從備份還原）。
   * 換了一份或倒退時丟掉手上的、照這份，回 true（要再拿一次，補上倒退那段時間推來、被丟掉的）。
   */
  load(snapshot: DrawingsResponse, knownBefore?: number): boolean {
    if (!isRecord(snapshot) || !isSeq(snapshot.revision) || !Array.isArray(snapshot.drawings)) return false;
    const touched = new Set<InstrumentId>();
    const replaced = (this.#epoch !== undefined && snapshot.epoch !== this.#epoch) || (knownBefore !== undefined && snapshot.revision < knownBefore);
    for (const d of snapshot.drawings) freezeDrawing(d);
    if (replaced) {
      for (const entry of this.#lines.values()) touched.add(entry.drawing.instrument);
      this.#lines = new Map();
      this.#gone = new Map();
      this.#revision = 0;
    }
    this.#epoch = typeof snapshot.epoch === 'string' ? snapshot.epoch : this.#epoch;
    const next = new Map<string, Entry>();
    for (const d of snapshot.drawings) {
      if (!trackable(d)) continue;
      const tomb = this.#gone.get(d.id);
      if (tomb && tomb.revision >= d.revision) continue; // 拿的途中又被刪掉了
      const mine = this.#lines.get(d.id);
      if (mine && mine.drawing.revision >= d.revision) { next.set(d.id, mine); continue; } // 推來的比整份新（一樣新的沿用手上的，沒變不算變動）
      next.set(d.id, { drawing: d, seq: snapshot.revision });
    }
    // 整份裡沒有：比整份新、推來的留著；其他的是在別台刪掉了（或伺服器整理時清掉了）
    for (const [id, entry] of this.#lines) if (!next.has(id) && entry.seq > snapshot.revision) next.set(id, entry);
    for (const [id, entry] of this.#lines) if (next.get(id) !== entry) touched.add(entry.drawing.instrument);
    for (const [id, entry] of next) if (this.#lines.get(id) !== entry) touched.add(entry.drawing.instrument);
    this.#lines = next;
    // 整份已經算進去的刪除不用再記
    for (const [id, tomb] of this.#gone) if (tomb.seq <= snapshot.revision) this.#gone.delete(id);
    this.#revision = Math.max(this.#revision, snapshot.revision);
    this.#snapshotRevision = replaced ? snapshot.revision : Math.max(this.#snapshotRevision, snapshot.revision);
    this.#changed(touched, touched.size > 0 || replaced);
    return replaced;
  }

  /** 推來的變動（任何一台改的，包括自己）。 */
  applyChange(change: DrawingChange): void {
    if (!isRecord(change) || !isSeq(change.revision)) return;
    const touched = new Set<InstrumentId>();
    for (const d of Array.isArray(change.drawings) ? change.drawings : []) this.#applyLine(d, change.revision, touched);
    for (const x of Array.isArray(change.deleted) ? change.deleted : []) this.#applyDeleted(x, change.revision, touched);
    this.#revision = Math.max(this.#revision, change.revision);
    this.#changed(touched);
  }

  /** 自己送的指令的結果。 */
  result(opId: string | null, result: DrawingResult): void {
    const p = opId === null ? undefined : this.#pending.get(opId);
    if (!p || !isRecord(result)) return;
    const id = this.#pendingId(p);
    const waiting = this.#waitingBefore(p, id);
    if (!result.ok && (result.code === 'internal' || waiting.length)) {
      // 伺服器出錯、沒存成（或前面同一條線的還在等重送，這一筆的拒絕可能是因為那一筆）：留著，之後新下的只排隊，
      // 隔一段時間整批照順序重送（backlog「internal 之後的順序」）
      p.sent = false;
      p.retry = true;
      this.#queued = true;
      if (!this.#retryTimer && !this.#retryDue) {
        const timer = setTimeout(() => { this.#retryTimer = undefined; this.#retryDue = true; this.#retryNow(); }, this.#deps.retryMs ?? 3000);
        (timer as { unref?: () => void }).unref?.();
        this.#retryTimer = timer;
      }
      this.#retryNow();
      return;
    }
    const touched = new Set<InstrumentId>();
    const instrument = this.#pendingInstrument(p);
    if (instrument !== undefined) touched.add(instrument);
    this.#pending.delete(p.opId);
    // 同一條線之後的成功了：前面等著重送的那幾筆已經過時，不送（舊的修改不蓋掉新的）
    if (result.ok) for (const q of waiting) this.#pending.delete(q.opId);
    if (result.ok) {
      if (result.drawing) this.#applyLine(result.drawing, result.revision, touched);
      else if (result.deleted && instrument !== undefined) this.#applyDeleted({ id: result.id, instrument, revision: result.lineRevision }, result.revision, touched);
      // 沒內容也沒刪：那條線在伺服器上已經清掉了，什麼都不套（不用自己送的那一份頂著：會把別台刪掉的加回來，獨立查核第 1 輪 R1-1）
      this.#revision = Math.max(this.#revision, result.revision);
    } else {
      const reject: DrawingReject = { op: p.command.op, id: this.#pendingId(p), instrument, code: result.code, check: result.check };
      for (const fn of this.#rejectListeners) {
        try { fn(reject); } catch { /* 畫面的錯不影響存檔 */ }
      }
    }
    this.#changed(touched, true);
    this.#retryNow();
  }

  /**
   * 另一個分頁存的那一份（這個分頁晚拿到存檔的鎖，sync.ts）：那一頁還沒有結果的指令接在這裡的後面（同一個編號的不重複），
   * 線照版本取新的；再存一次。主程式連著時接著叫 resend()。
   */
  adopt(saved: unknown): void {
    const other = parseSaved(saved);
    if (!other) { this.#save(); return; }
    const touched = new Set<InstrumentId>();
    if (other.epoch === this.#epoch || this.#epoch === undefined) {
      if (this.#epoch === undefined && other.epoch !== undefined) this.#epoch = other.epoch;
      for (const e of other.lines) this.#applyLine(e.drawing, e.seq, touched);
      for (const [id, tomb] of other.gone) this.#applyDeleted({ id, ...tomb }, tomb.seq, touched);
      this.#revision = Math.max(this.#revision, other.revision);
    }
    for (const p of other.pending) {
      if (this.#pending.has(p.opId)) continue;
      this.#pending.set(p.opId, p);
      this.#queued = true;
      const instrument = this.#pendingInstrument(p);
      if (instrument !== undefined) touched.add(instrument);
    }
    this.#changed(touched, true);
  }

  // ---- 內部 ----

  /** p 之前、同一條線、在等重送的。 */
  #waitingBefore(p: Pending, id: string): Pending[] {
    const out: Pending[] = [];
    for (const q of this.#pending.values()) {
      if (q === p) break;
      if (q.retry && this.#pendingId(q) === id) out.push(q);
    }
    return out;
  }

  /** 重送的時間到了：送出去的都有結果才整批重送（不然還在路上的那一筆和重送的會交錯）。 */
  #retryNow(): void {
    if (!this.#retryDue) return;
    for (const p of this.#pending.values()) if (p.sent) return;
    this.resend();
  }

  #now(): number { return this.#deps.now?.() ?? Date.now() * 1000; }

  #command(command: DrawingCommand, instrument: InstrumentId, view?: Drawing): string {
    const opId = `d${(this.#deps.newId ?? newDrawingId)()}`.slice(0, 64);
    const p: Pending = { opId, command, sent: false, view };
    this.#pending.set(opId, p);
    // 先存進裝置（排隊的關掉 App 也還在），再送伺服器；沒連上就等 connected() 再送
    this.#changed(new Set([instrument]));
    // 前面還有沒送出去的（沒連上時排的）：只排隊，等 connected() 照順序一起送，不插隊（獨立查核第 1 輪 R1-3）
    if (!this.#queued) p.sent = this.#deps.transport.send({ type: 'drawing.command', opId, command });
    this.#queued ||= !p.sent;
    return opId;
  }

  #applyLine(d: unknown, seq: number, touched: Set<InstrumentId>): void {
    if (!trackable(d)) return;
    const known = Math.max(this.#lines.get(d.id)?.drawing.revision ?? -1, this.#gone.get(d.id)?.revision ?? -1);
    if (d.revision <= known) return;
    const before = this.#lines.get(d.id)?.drawing.instrument;
    if (before !== undefined) touched.add(before);
    this.#lines.set(d.id, { drawing: freezeDrawing(d), seq });
    this.#gone.delete(d.id);
    touched.add(d.instrument);
  }

  #applyDeleted(x: unknown, seq: number, touched: Set<InstrumentId>): void {
    if (!isRecord(x) || typeof x.id !== 'string' || typeof x.instrument !== 'string' || !isSeq(x.revision)) return;
    const known = Math.max(this.#lines.get(x.id)?.drawing.revision ?? -1, this.#gone.get(x.id)?.revision ?? -1);
    if (x.revision <= known) return;
    this.#lines.delete(x.id);
    this.#gone.set(x.id, { revision: x.revision, seq, instrument: x.instrument });
    touched.add(x.instrument);
  }

  #pendingId(p: Pending): string {
    const c = p.command;
    return c.op === 'create' || c.op === 'update' ? c.drawing.id : c.id;
  }

  #pendingInstrument(p: Pending): InstrumentId | undefined {
    const c = p.command;
    if (c.op === 'create' || c.op === 'update') return c.drawing.instrument;
    if (p.view) return p.view.instrument;
    return this.#lines.get(c.id)?.drawing.instrument ?? this.#gone.get(c.id)?.instrument;
  }

  #instrumentOf(id: string): InstrumentId | undefined {
    let found = this.#lines.get(id)?.drawing.instrument;
    for (const p of this.#pending.values()) if (this.#pendingId(p) === id) found = this.#pendingInstrument(p) ?? found;
    return found;
  }

  /** persist：要不要存進裝置（預設是有哪一檔變了；推播來的、自己早就有的那一份不寫，backlog「沒變不寫」）。 */
  #changed(instruments: ReadonlySet<InstrumentId>, persist = instruments.size > 0): void {
    for (const instrument of instruments) this.#views.delete(instrument);
    if (this.#batchDepth > 0) {
      for (const instrument of instruments) this.#batchTouched.add(instrument);
      this.#batchPersist ||= persist;
      return;
    }
    if (persist) this.#save();
    if (!instruments.size) return;
    for (const fn of this.#listeners) {
      try { fn(instruments); } catch { /* 畫面的錯不影響存檔 */ }
    }
  }

  #state(): SavedDrawings {
    return {
      format: 1, epoch: this.#epoch, revision: this.#revision,
      lines: [...this.#lines.values()], gone: [...this.#gone],
      pending: [...this.#pending.values()].map((p) => ({ opId: p.opId, command: p.command, view: p.view })),
    };
  }

  /** 存進裝置：同一時間只寫一次，寫的期間又變了就再寫一次（寫最新的那一份）。 */
  #save(): void {
    const persistence = this.#deps.persistence;
    if (!persistence) return;
    if (this.#saving) { this.#saveAgain = true; return; }
    const run = async () => {
      do {
        this.#saveAgain = false;
        try { await persistence.save(this.#state()); } catch { /* 存不了也照常：伺服器有正本 */ }
      } while (this.#saveAgain);
      this.#saving = undefined;
    };
    this.#saving = run();
  }

  /** 讀裝置上存的那一份。 */
  #restore(saved: unknown): void {
    const state = parseSaved(saved);
    if (!state) return;
    this.#revision = state.revision;
    if (state.epoch !== undefined) this.#epoch = state.epoch;
    for (const e of state.lines) this.#lines.set(e.drawing.id, e);
    for (const [id, tomb] of state.gone) this.#gone.set(id, tomb);
    for (const p of state.pending) this.#pending.set(p.opId, p);
    this.#queued = this.#pending.size > 0;
  }
}

/** 讀存檔（自己的或另一個分頁的）：看不懂的部分略過，整份看不懂回 undefined。 */
function parseSaved(saved: unknown): { epoch: string | undefined; revision: number; lines: Entry[]; gone: [string, Tomb][]; pending: Pending[] } | undefined {
  if (!isRecord(saved) || saved.format !== 1 || !isSeq(saved.revision)) return undefined;
  const lines: Entry[] = [];
  for (const e of Array.isArray(saved.lines) ? saved.lines : []) {
    if (isRecord(e) && trackable(e.drawing) && isSeq(e.seq)) lines.push({ drawing: freezeDrawing(e.drawing), seq: e.seq });
  }
  const gone: [string, Tomb][] = [];
  for (const g of Array.isArray(saved.gone) ? saved.gone : []) {
    if (!Array.isArray(g) || typeof g[0] !== 'string' || !isRecord(g[1])) continue;
    const t = g[1];
    if (isSeq(t.revision) && isSeq(t.seq) && typeof t.instrument === 'string') gone.push([g[0], { revision: t.revision, seq: t.seq, instrument: t.instrument }]);
  }
  const pending: Pending[] = [];
  for (const p of Array.isArray(saved.pending) ? saved.pending : []) {
    if (!isRecord(p) || typeof p.opId !== 'string' || !isRecord(p.command) || typeof p.command.op !== 'string') continue;
    const view = trackable(p.view) ? freezeDrawing(p.view) : undefined;
    pending.push({ opId: p.opId, command: freezeDrawing(p.command as unknown as DrawingCommand), sent: false, view });
  }
  return { epoch: typeof saved.epoch === 'string' ? saved.epoch : undefined, revision: saved.revision, lines, gone, pending };
}
