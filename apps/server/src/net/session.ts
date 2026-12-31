// 一台裝置的一條 WebSocket：第 0 版的協定（docs/tasks/skeleton.md 4a 第 4 點；💡 JSON，D-004 第 7 點）。
//
// 伺服器→裝置：
//   {type:'hello', protocol, tradingDay, now, source, market}  連上時第一則；now 是行情時鐘（裝置用它算資料多舊）；source、market 是來源與市場的狀態
//     sourceBlocked: 沒有啟動來源的原因（代碼，例如 VAULT_KEY_MISSING；Linux 部署打不開保管處時）；照常啟動時沒有
//     hostSupportEnds: 主機的作業系統哪一天（YYYY-MM-DD）停止安全更新；Linux 部署、快到或過了才有
//     others:[{market, tradingDay, from, to, revision}]        主要市場以外的市場（期貨）現在的交易日；只跑主要市場時沒有。tradingDay 那一則一樣
//   {type:'source', state}                                      來源的狀態變了（connected、reconnecting、down）
//   {type:'subscribed', streams:[{stream, generation, seq}]}    新訂的資料流目前的世代與流水號（在那個世代的第一筆資料之前）
//   {type:'data', stream, generation, data}                    標準資料（data.seq 是流水號）
//   {type:'reset', stream, generation, seq}                     補不回來了：裝置清掉這條、從 seq 之後接（逐筆面板標一個缺口）。
//                                                               換世代時 seq 是 0；resume 補不回來（超出保留範圍、世代不同、要補的加起來超過上限的一半）時是目前的流水號
//   {type:'snapshot.version', version, refreshedAt}、{type:'mode', instrument, mode}、{type:'market.state', state}
//   {type:'tradingDay', tradingDay}                             換日了：裝置重新拿全市場快照
//   {type:'corporateAction', action}                            換日時看出來的除權息（草案 2.10）：裝置更新還原權息的 K 線
//   {type:'watchlist.result', opId, result}、{type:'watchlist.change', change}
//   {type:'alert.result', opId, result}、{type:'alert.change', change}、{type:'alert.event', event}   到價提醒（第一批 4a）
//   {type:'alert.mode', snapshotMode}   改用快照判斷的那幾檔（4b）
//   {type:'setting.result', opId, result}、{type:'setting.change', change}   跟著人走的設定（docs/tasks/ma-lines.md 3.8）
//   {type:'drawing.result', opId, result}、{type:'drawing.change', change}   畫的線（docs/tasks/drawing.md 第 2 段）
//   {type:'analysis', state}、{type:'analysis.reply', id, reply}、{type:'analysis.result', opId, result}   交易分析（docs/tasks/trade-analysis.md 3.10）：狀態和庫存一樣，回答只給問的那一台；沒有帳務功能的伺服器不送。不寫進 log
//   {type:'holdings', state}   庫存（docs/tasks/accounting.md 第 3 段）：連上時送一次，變了再送，整份換掉；state 是 null 就清掉畫面。不寫進 log
//   {type:'ping', t}、{type:'pong', t, now}、{type:'error', code, message}    pong 的 now 是行情時鐘：裝置用 ping 的來回時間推算伺服器的時鐘
//   {type:'watchlist.live', notRealtime:{群組 id: 檔數}, always:{count, over}}   每一組有幾檔不是即時（只要快照的組不列）、
//     一直即時的群組比名額多幾檔（自選股第 2 段）：連上時送一次，之後變了用匯流排推
//   mode 的值：realtime、snapshot、none（沒人要）。用 watchlist 的用途訂一檔時，先送那一檔現在的 mode（之後變了用匯流排推）
// 裝置→伺服器：
//   {type:'subscribe', purpose, instruments}                    viewing、recent、preload 會向來源訂；watchlist 只收快照（訂閱由伺服器的自選股決定）
//                                                               一則最多 maxInstruments 檔；watchlist 一條連線加起來最多 WATCHLIST_STREAM_LIMIT 檔，其他用途最多 maxInstruments 檔
//   {type:'watchlist.viewing', groups}                          正在看的自選股群組（整份換掉，自選股第 2 段）：伺服器照這個排即時名額
//   {type:'unsubscribe', purpose, instruments}
//   {type:'resume', purpose, instruments, streams:[{stream, generation, seq}]}
//       重連後用：和 subscribe 一樣，另外帶每條逐筆資料流最後收到的流水號。世代相同、還在保留範圍內的從下一筆補，否則送 reset。
//       resume 和訂閱是同一則訊息：分成兩則的話，兩則之間到的新成交會排在補的前面。
//       補得回來的那幾條，補的那一段之後送 subscribed（位置是補到的最後一筆；一筆都沒漏的也送），補不回來的送 reset。
//       resume 只用在新的連線；同一條連線上退訂之後再訂，用 subscribe。同一個世代裡，裝置收到流水號不大於自己最後一筆的逐筆一律丟掉（換世代時流水號從 0 重算）
//       （同一條連線上再 resume 時，已經在路上的那一段會再補一次：第 4 段第二輪審查 R2-S4）。
//   {type:'watchlist.command', opId, command}、{type:'alert.command', opId, command}、{type:'ping', t}、{type:'pong', t}
//   {type:'alert.received', now, rtt, receipts:[{eventId, at}]}   手機收到推播的時間（4b，B1-4-10）
//   {type:'setting.put', opId, key, value}   存一筆跟著人走的設定（value 是 null 是刪掉）
//   {type:'analysis.query', id, revision, query}、{type:'analysis.command', opId, command}   查交易分析、存它的設定：每一則都有回答
//   {type:'holdings.refresh'}、{type:'holdings.cancel'}   按「更新」庫存、取消排著的：沒有回應，結果看下一則 holdings
//   {type:'drawing.command', opId, command}   改一條畫的線（同一條連線送來的照順序做；線的內容不寫進 log）
//
// 先後順序：同一條資料流，subscribed 或 reset 一定在那個世代的第一筆資料之前；補的那一段一定在之後的新資料之前。做法是
// 「先送的」另外排一個佇列（subscribed、狀態最新的一筆、補的那一段），一律比匯流排的佇列先送；匯流排的佇列在訂下去之後才收新資料。
//
// 送不出去：只有作業系統的緩衝區沒滿、而且這邊的緩衝區少於 💡 64 KB 時才拿下一批。逐筆的佇列超過 💡 10,000 筆、或還沒送出的位元組
// 超過 💡 4 MB 就斷線（裝置重連後用 resume 補）。「狀態」由匯流排的佇列只留最新一筆。
// 💡 每 15 秒送一次 ping；30 秒沒收到裝置的任何訊息就斷線。
import { WATCHLIST_STREAM_LIMIT } from '@istock/model';
import type { InstrumentId, Micros, TradingDay } from '@istock/model';
import type { Bus, Delivery, QueueItem } from '../core/bus.ts';
import type { Logger } from '../core/log.ts';
import type { Timers } from '../core/scheduler.ts';
import { realTimers } from '../core/scheduler.ts';
import type { Purpose } from '../core/subscriptions.ts';
import type { WatchlistService } from '../core/watchlist.ts';
import type { AlertService } from '../core/alerts.ts';
import type { AlertResult, AnalysisCommandResult, MarketDayInfo, UserSettingResult, WatchlistAlways } from '@istock/model';
import type { UserSettingsService } from '../core/user-settings.ts';
import type { HoldingsService } from '../accounting/holdings.ts';
import { refused } from '../analysis/refused.ts';
import type { AnalysisService } from '../analysis/service.ts';
import type { DrawingService } from '../core/drawings.ts';
import type { DrawingResult } from '@istock/model';
import type { CommandResult, WatchlistChange } from '../storage/userdata-db.ts';
import { isValidInstrument } from '../storage/userdata-db.ts';
import { CLOSE } from './websocket.ts';
import type { WebSocketConnection } from './websocket.ts';

export const PROTOCOL_VERSION = 0;

export interface SessionLimits {
  /** 💡 佇列裡最多幾筆逐筆成交。 */
  maxEvents: number;
  /** 💡 還沒送出的位元組上限（「先送的」佇列加上這邊的緩衝區）。 */
  maxBytes: number;
  /** 💡 這邊的緩衝區少於這個才拿下一批。 */
  highWaterBytes: number;
  /** 💡 一則訊息最多幾檔；watchlist 以外的用途一條連線加起來也是這個數。 */
  maxInstruments: number;
  /** 💡 watchlist 的用途一條連線加起來最多幾檔（只收快照）。 */
  maxWatchlist: number;
  /** 💡 ping 的間隔與多久沒收到訊息就斷線（毫秒）。 */
  pingMs: number;
  silenceMs: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = {
  maxEvents: 10_000, maxBytes: 4 * 1024 * 1024, highWaterBytes: 64 * 1024, maxInstruments: 200, maxWatchlist: WATCHLIST_STREAM_LIMIT, pingMs: 15_000, silenceMs: 30_000,
};

/** 交易分析的查詢一條連線最多排幾則，再多的回 busy；指令的編號最多幾個字。 */
const MAX_QUESTIONS = 32;
const MAX_OP_ID = 100;
/** 一則 watchlist.viewing 最多幾組（自選股的群組上限）。 */
const MAX_VIEWING_GROUPS = 50;

/** 會話要用到的核心的部分。 */
export interface SessionCore {
  readonly bus: Bus;
  readonly watchlist: Pick<WatchlistService, 'apply'>;
  readonly alerts?: Pick<AlertService, 'apply'> & Partial<Pick<AlertService, 'received'>>;
  readonly userSettings?: Pick<UserSettingsService, 'put'>;
  readonly drawings?: Pick<DrawingService, 'apply'>;
  readonly announcedDay: TradingDay | undefined;
  /** 主要市場以外的市場現在的交易日。 */
  marketDays?(): MarketDayInfo[];
  /** 來源與市場的狀態（hello 帶給裝置；之後變了用 source、market.state 推）。 */
  status?(): { source: string | undefined; sourceBlocked?: string; market: string };
  setDemand(device: string, purpose: Purpose, instruments: readonly InstrumentId[]): void;
  /** 這條連線正在看的自選股群組（自選股第 2 段）。 */
  setViewingGroups?(device: string, groupIds: readonly string[], instruments?: readonly InstrumentId[]): void;
  removeDevice(device: string): void;
  streamsFor(purpose: Purpose | 'watchlist', instrument: InstrumentId): string[];
  instrument(id: InstrumentId): unknown;
  /** 一檔現在向來源訂閱的狀態（沒人要是 undefined）。 */
  mode?(instrument: InstrumentId): 'realtime' | 'snapshot' | undefined;
  /** 自選股的即時狀態（watchlist.live）。 */
  watchlistLive?(): { notRealtime: Record<string, number>; always: WatchlistAlways };
}

export interface SessionOptions {
  /** 這條連線在核心裡的名字（需求照連線分）。 */
  id: string;
  deviceId: string;
  ws: WebSocketConnection;
  core: SessionCore;
  marketNow: () => Micros;
  hostSupportEnds?: (() => string | undefined) | undefined;
  /** 庫存（../accounting/holdings.ts）；沒有接帳務的伺服器沒有。 */
  holdings?: Pick<HoldingsService, 'state' | 'refresh' | 'cancel'> | undefined;
  /** 交易分析（../analysis/service.ts）；沒有接帳務的伺服器沒有。 */
  analysis?: Pick<AnalysisService, 'state' | 'query' | 'command'> | undefined;
  /** 系統時鐘（毫秒）：ping 用。 */
  now?: () => number;
  timers?: Timers;
  limits?: Partial<SessionLimits>;
  log?: Logger | undefined;
  onClose?: () => void;
}

export interface DeviceSession {
  readonly id: string;
  readonly deviceId: string;
  /** 匯流排的佇列有幾筆、幾筆逐筆成交，「先送的」佇列有幾個位元組（測試與狀態用）。 */
  stats(): { queued: number; events: number; frontBytes: number; streams: number; held: boolean };
  /** 只開模擬行情時的控制：停住或恢復送出（測試的背壓）。 */
  hold(on: boolean): void;
  /** 推一則控制訊息（例如自選股變了）。 */
  sendControl(message: Record<string, unknown>): void;
  close(code?: number): void;
}

const PURPOSES = new Set(['viewing', 'recent', 'preload', 'watchlist']);
const isEventStream = (stream: string) => stream.startsWith('trade|');

export function createSession(options: SessionOptions): DeviceSession {
  const { ws, core, log } = options;
  const limits = { ...DEFAULT_SESSION_LIMITS, ...options.limits };
  const timers = options.timers ?? realTimers;
  const now = options.now ?? Date.now;
  let closed = false;
  let held = false;
  let lastHeard = now();
  /** 「先送的」佇列：每一則記下屬於哪條資料流（退訂時一起丟掉）。 */
  const front: { text: string; bytes: number; stream?: string }[] = [];
  let frontBytes = 0;
  /** 每種用途要的那幾檔。 */
  const wants = new Map<string, Set<InstrumentId>>();
  const consumer = core.bus.attach({
    maxEvents: limits.maxEvents,
    onReadable: () => pump(),
    onOverflow: () => {
      log?.warn('session.overflow', { session: options.id });
      close(CLOSE.tryAgain);
    },
  });

  const serialize = (item: QueueItem): string => {
    if (item.type === 'data') return JSON.stringify({ type: 'data', stream: item.stream, generation: item.generation, data: item.data });
    if (item.type === 'reset') return JSON.stringify({ type: 'reset', stream: item.stream, generation: item.generation, seq: 0 });
    const type = item.key.split('|')[0];
    return JSON.stringify({ ...(item.message as Record<string, unknown>), type });
  };

  const pushFront = (text: string, stream?: string) => {
    const bytes = Buffer.byteLength(text);
    front.push({ text, bytes, ...(stream ? { stream } : {}) });
    frontBytes += bytes;
  };
  /** 退掉的資料流在「先送的」佇列裡還沒送的丟掉：之後再訂、再補時不會重複。一次退好幾條也只掃一遍（R2-N1）。 */
  const dropFront = (streams: ReadonlySet<string>) => {
    if (streams.size === 0) return;
    let kept = 0;
    for (const item of front) {
      if (item.stream !== undefined && streams.has(item.stream)) frontBytes -= item.bytes;
      else front[kept++] = item;
    }
    front.length = kept;
  };

  const tooMuch = () => frontBytes + ws.bufferedBytes > limits.maxBytes;

  function pump() {
    if (closed || !ws.open) return;
    // 停住（測試的背壓）時照樣看上限：「先送的」佇列一直長大也要斷線。
    if (tooMuch()) { log?.warn('session.overflow', { session: options.id, bytes: true }); close(CLOSE.tryAgain); return; }
    if (held) return;
    while (!closed && ws.open && !ws.needsDrain && ws.bufferedBytes < limits.highWaterBytes) {
      if (front.length) {
        const entry = front.shift()!;
        frontBytes -= entry.bytes;
        ws.send(entry.text);
        continue;
      }
      const items = consumer.take(64);
      if (!items.length) break;
      for (const item of items) ws.send(serialize(item));
    }
    askNext();
  }

  ws.onDrain(() => pump());

  const send = (message: Record<string, unknown>) => {
    pushFront(JSON.stringify(message));
    pump();
  };
  const error = (code: string, message: string) => send({ type: 'error', code, message });

  /** 現在要收的資料流。 */
  const wantedStreams = () => {
    const out = new Set<string>();
    for (const [purpose, set] of wants) for (const instrument of set) for (const stream of core.streamsFor(purpose as Purpose, instrument)) out.add(stream);
    return out;
  };

  const applyDemand = (purpose: string) => {
    if (purpose === 'watchlist') return;
    core.setDemand(options.id, purpose as Purpose, [...(wants.get(purpose) ?? [])]);
  };

  /** 已經訂下去的資料流。 */
  const subscribedStreams = new Set<string>();
  const streamsOf = () => [...subscribedStreams];

  /** 訂新的資料流（resume 帶的那幾條照流水號補）。 */
  const syncStreams = (resumeFrom: Map<string, { generation: string; seq: number }>) => {
    const wanted = wantedStreams();
    for (const stream of [...wanted].sort()) {
      if (consumer.subscribed(stream)) continue;
      const from = resumeFrom.get(stream);
      const state = consumer.subscribe(stream);
      if (isEventStream(stream) && from) {
        const replay = core.bus.replay(stream, from.generation, from.seq);
        if (replay.ok) {
          // 補的那一段放得下才補：加起來超過預算（上限的一半）的那幾條改送 reset，不然一筆都沒送就超過上限、
          // 斷線，裝置帶同樣的 resume 重連又一樣（第 4 段第一輪審查 R1-M2）。
          const texts = replay.items.map((delivery) => serialize(delivery));
          const bytes = texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
          if (frontBytes + bytes <= limits.maxBytes / 2) {
            for (const text of texts) pushFront(text, stream);
            // 補完再送一則 subscribed（位置就是補到的那一筆）：裝置靠它知道這條訂上了。斷線期間一筆都沒有的那一條，
            // 不送的話裝置什麼都收不到，會一直當成只有快照（第 5 段第一輪審查 R1-M1）。
            pushFront(JSON.stringify({ type: 'subscribed', streams: [{ stream, generation: state.generation, seq: state.seq }] }), stream);
            continue;
          }
        }
        pushFront(JSON.stringify({ type: 'reset', stream, generation: state.generation, seq: state.seq }), stream);
        continue;
      }
      pushFront(JSON.stringify({ type: 'subscribed', streams: [{ stream, generation: state.generation, seq: state.seq }] }), stream);
      if (!isEventStream(stream)) {
        const latest: Delivery | undefined = core.bus.latest(stream);
        if (latest && latest.generation === state.generation) pushFront(serialize(latest), stream);
      }
    }
    // 不再要的資料流：退掉（兩個佇列裡那幾條還沒送的一起丟掉）。
    const dropped = new Set<string>();
    for (const stream of streamsOf()) if (!wanted.has(stream)) { consumer.unsubscribe(stream); dropped.add(stream); subscribedStreams.delete(stream); }
    dropFront(dropped);
    for (const stream of wanted) subscribedStreams.add(stream);
  };
  const readInstruments = (value: unknown): InstrumentId[] | undefined => {
    if (!Array.isArray(value) || value.length > limits.maxInstruments) return undefined;
    if (!value.every((id) => isValidInstrument(id))) return undefined;
    return [...new Set(value as InstrumentId[])].filter((id) => core.instrument(id) !== undefined);
  };

  const onSubscribe = (message: Record<string, unknown>, add: boolean) => {
    const purpose = message.purpose;
    const instruments = readInstruments(message.instruments);
    if (typeof purpose !== 'string' || !PURPOSES.has(purpose) || !instruments) { error('badMessage', 'subscribe 的格式不對'); return; }
    const resumeFrom = new Map<string, { generation: string; seq: number }>();
    if (message.type === 'resume') {
      if (!Array.isArray(message.streams) || message.streams.length > limits.maxInstruments * 4) { error('badMessage', 'resume 的格式不對'); return; }
      for (const entry of message.streams as unknown[]) {
        const e = entry as { stream?: unknown; generation?: unknown; seq?: unknown };
        if (typeof e?.stream === 'string' && typeof e.generation === 'string' && Number.isSafeInteger(e.seq)) resumeFrom.set(e.stream, { generation: e.generation, seq: e.seq as number });
      }
    }
    let set = wants.get(purpose);
    if (!set) { set = new Set(); wants.set(purpose, set); }
    // 超過上限就整則拒絕、原本訂著的不動（先算加了之後的大小，不先改再退：R1-S3）。
    // 自選股（只收快照）可以多一點：裝置訂正在看的群組，一組最多 500 檔（自選股第 2 段）。
    const cap = purpose === 'watchlist' ? limits.maxWatchlist : limits.maxInstruments;
    if (add && new Set([...set, ...instruments]).size > cap) {
      error('tooMany', `一種用途最多 ${cap} 檔`);
      return;
    }
    for (const id of instruments) {
      if (add) set.add(id);
      else set.delete(id);
    }
    // 正在看的自動群組的股票只算這條連線真的訂了的（訂的時候被拒絕的不佔名額）：訂閱變了重新交一次，排在算 mode 之前
    if (purpose === 'watchlist') pushViewing();
    applyDemand(purpose);
    // 裝置要知道伺服器有沒有拿到即時的名額（自選股的列、正在看的個股都一樣）：先送現在的（之後變了由匯流排推，晚到的那一則一定是最新的），
    // 排在 subscribed 前面（裝置收到逐筆的 subscribed 時已經知道 mode，不會先暫時當成即時：第 2 輪 R2 修正引入）。
    // 還沒送出去就不要了（沒有用途再要它）的，跟資料流一起丟掉。
    if (add && core.mode) {
      for (const instrument of instruments) pushFront(JSON.stringify({ type: 'mode', instrument, mode: core.mode(instrument) ?? 'none' }), `mode|${instrument}`);
    } else if (!add) {
      const gone = new Set(instruments.filter((id) => ![...wants.values()].some((w) => w.has(id))).map((id) => `mode|${id}`));
      if (gone.size) dropFront(gone);
    }
    syncStreams(resumeFrom);
    pump();
  };

  const onViewing = (message: Record<string, unknown>) => {
    const groups = message.groups;
    if (!Array.isArray(groups) || groups.length > MAX_VIEWING_GROUPS || !groups.every((g) => typeof g === 'string')) { error('badMessage', 'watchlist.viewing 的格式不對'); return; }
    // 正在看的自動群組的股票（第 5 段）：沒帶是沒有；格式不對的那幾檔由自選股的服務略過
    const items = message.instruments;
    if (items !== undefined && (!Array.isArray(items) || items.length > WATCHLIST_STREAM_LIMIT || !items.every((g) => typeof g === 'string'))) { error('badMessage', 'watchlist.viewing 的格式不對'); return; }
    // 格式不對的先丟掉再留著（每次訂閱變了都再過濾一次這份）
    viewing = { groups: groups as string[], items: ((items ?? []) as string[]).filter((id) => isValidInstrument(id)) };
    viewingSent = undefined;
    pushViewing();
  };
  // 裝置說正在看的（群組與自動群組的股票）。股票只交這條連線用 watchlist 的用途訂了的：裝置先送這則、再訂，訂好時再交一次；
  // 商品表裡沒有的、訂的時候被拒絕的都不會在裡面（獨立查核第 2、3 輪）
  let viewing: { groups: string[]; items: string[] } | undefined;
  let viewingSent: string | undefined;
  function pushViewing(): void {
    if (!viewing) return;
    const subscribed = wants.get('watchlist');
    const items = viewing.items.filter((id): id is InstrumentId => isValidInstrument(id) && (subscribed?.has(id) ?? false));
    const key = `${viewing.groups.join(',')}|${items.join(',')}`;
    if (key === viewingSent) return;
    viewingSent = key;
    core.setViewingGroups?.(options.id, viewing.groups, items);
  }

  const onWatchlist = async (message: Record<string, unknown>) => {
    const opId = message.opId;
    let result: CommandResult;
    try {
      result = await core.watchlist.apply({ opId: opId as string, deviceId: options.deviceId, command: message.command as never });
    } catch (e) {
      log?.error('session.watchlist-failed', e);
      if (!closed) error('internal', '自選股的指令沒做成，請重試');
      return;
    }
    if (!closed) send({ type: 'watchlist.result', opId: typeof opId === 'string' ? opId : null, result });
  };

  const onSetting = async (message: Record<string, unknown>) => {
    const opId = typeof message.opId === 'string' ? message.opId : null;
    let result: UserSettingResult;
    try {
      if (!core.userSettings) throw new Error('沒有跟著人走的設定');
      result = await core.userSettings.put(message.key as string, message.value === undefined ? null : message.value);
    } catch (e) {
      log?.error('session.setting-failed', e);
      // 照樣回結果（裝置才知道這一筆沒存成，不會一直以為還在等）
      result = { ok: false, code: 'internal' };
    }
    if (!closed) send({ type: 'setting.result', opId, result });
  };

  const onDrawing = async (message: Record<string, unknown>) => {
    const opId = typeof message.opId === 'string' ? message.opId : null;
    let result: DrawingResult;
    try {
      if (!core.drawings) throw new Error('沒有畫線');
      result = await core.drawings.apply({ opId: opId as string, deviceId: options.deviceId, command: message.command as never });
    } catch (e) {
      // 錯誤只記名稱與訊息（儲存丟出的不帶線的內容）
      log?.error('session.drawing-failed', e);
      // 照樣回結果：裝置留著這一筆、下次連上再送（不會以為存好了）
      result = { ok: false, code: 'internal' };
    }
    if (!closed) send({ type: 'drawing.result', opId, result });
  };

  /** 交易分析的查詢：一次問一則，回答送得差不多了才問下一則。好幾則大的一起排，會把連線撐斷、報價跟著斷。 */
  const questions: { id: number; revision: unknown; query: unknown }[] = [];
  let asking = false;
  const answer = (id: number, reply: string) => { if (!closed) { pushFront(`{"type":"analysis.reply","id":${id},"reply":${reply}}`); pump(); } };
  const onQuestion = (message: Record<string, unknown>) => {
    const { id, revision, query } = message;
    if (!Number.isSafeInteger(id)) { error('badMessage', '查詢沒有編號'); return; }
    if (questions.length >= MAX_QUESTIONS) { answer(id as number, refused('busy')); return; }
    questions.push({ id: id as number, revision, query });
    askNext();
  };
  function askNext() {
    if (asking || closed || !questions.length || frontBytes + ws.bufferedBytes > limits.highWaterBytes) return;
    const { id, revision, query } = questions.shift()!;
    asking = true;
    (options.analysis?.query(revision, query) ?? Promise.resolve(refused('notReady'))).catch(() => { log?.warn('session.analysis-failed'); return refused('failed'); })
      .then((reply) => { asking = false; answer(id, reply); askNext(); });
  }
  const onAnalysis = async (message: Record<string, unknown>) => {
    const { opId } = message;
    if (typeof opId !== 'string' || !opId || opId.length > MAX_OP_ID) { send({ type: 'analysis.result', opId: null, result: { ok: false, code: 'badOpId' } }); return; }
    let result: AnalysisCommandResult;
    try { result = await options.analysis?.command(message.command) ?? { ok: false, code: 'notReady' }; } catch { log?.warn('session.analysis-failed'); result = { ok: false, code: 'internal' }; }
    if (!closed) send({ type: 'analysis.result', opId, result });
  };

  const onAlert = async (message: Record<string, unknown>) => {
    const opId = message.opId;
    let result: AlertResult;
    try {
      if (!core.alerts) throw new Error('沒有到價提醒');
      result = await core.alerts.apply({ opId: opId as string, deviceId: options.deviceId, command: message.command as never });
    } catch (e) {
      log?.error('session.alert-failed', e);
      if (!closed) error('internal', '提醒的指令沒做成，請重試');
      return;
    }
    if (!closed) send({ type: 'alert.result', opId: typeof opId === 'string' ? opId : null, result });
  };

  /**
   * 手機收到推播的時間（B1-4-10）：裝置的時間換成伺服器的系統時鐘。收到這則的時間減掉「裝置送出時 − 收到推播時」，
   * 再減掉單程的網路時間（最近一次 ping 來回的一半）。格式不對、時間不合理的整則不收（量測用，不回錯）。
   */
  const onReceived = (message: Record<string, unknown>) => {
    const { now: deviceNow, rtt, receipts } = message;
    if (!core.alerts?.received || typeof deviceNow !== 'number' || !Number.isFinite(deviceNow) || !Array.isArray(receipts) || receipts.length > 100) return;
    const oneWay = typeof rtt === 'number' && rtt >= 0 && rtt <= 5_000 ? rtt / 2 : 0;
    const here = now();
    for (const receipt of receipts as unknown[]) {
      if (typeof receipt !== 'object' || receipt === null) continue;
      const { eventId, at } = receipt as Record<string, unknown>;
      if (!Number.isSafeInteger(eventId) || typeof at !== 'number' || !Number.isFinite(at)) continue;
      const ago = deviceNow - at;
      if (ago < 0 || ago > 24 * 3600 * 1000) continue;
      core.alerts.received(options.deviceId, eventId as number, Math.round((here - ago - oneWay) * 1000));
    }
  };

  ws.onMessage((text) => {
    lastHeard = now();
    let message: unknown;
    try { message = JSON.parse(text); } catch { message = undefined; }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      error('badMessage', '看不懂的訊息');
      close(CLOSE.policy);
      return;
    }
    const m = message as Record<string, unknown>;
    switch (m.type) {
      case 'subscribe':
      case 'resume': onSubscribe(m, true); return;
      case 'unsubscribe': onSubscribe(m, false); return;
      case 'watchlist.command': void onWatchlist(m); return;
      case 'watchlist.viewing': onViewing(m); return;
      case 'alert.command': void onAlert(m); return;
      case 'setting.put': void onSetting(m); return;
      case 'drawing.command': void onDrawing(m); return;
      case 'alert.received': onReceived(m); return;
      case 'analysis.query': onQuestion(m); return;
      case 'analysis.command': void onAnalysis(m); return;
      case 'holdings.refresh': options.holdings?.refresh(); return;
      case 'holdings.cancel': options.holdings?.cancel(); return;
      case 'ping': send({ type: 'pong', t: typeof m.t === 'number' ? m.t : null, now: options.marketNow() }); return;
      case 'pong': return;
      default: error('badMessage', '不認得的訊息類型');
    }
  });

  let pingTimer: unknown;
  const ping = () => {
    if (closed) return;
    if (now() - lastHeard >= limits.silenceMs) {
      log?.info('session.silent', { session: options.id });
      close(CLOSE.goingAway);
      return;
    }
    send({ type: 'ping', t: now() });
    pingTimer = timers.setTimeout(ping, limits.pingMs);
  };
  pingTimer = timers.setTimeout(ping, limits.pingMs);

  function close(code: number = CLOSE.normal) {
    if (closed) return;
    ws.close(code);
    finish();
  }

  function finish() {
    if (closed) return;
    closed = true;
    timers.clearTimeout(pingTimer);
    consumer.detach();
    core.removeDevice(options.id);
    front.length = 0;
    frontBytes = 0;
    options.onClose?.();
  }

  ws.onClose(() => finish());

  const state = core.status?.();
  const others = core.marketDays?.();
  const hostSupportEnds = options.hostSupportEnds?.();
  send({ type: 'hello', protocol: PROTOCOL_VERSION, tradingDay: core.announcedDay ?? null, now: options.marketNow(), source: state?.source ?? null, market: state?.market ?? null, ...(state?.sourceBlocked ? { sourceBlocked: state.sourceBlocked } : {}), ...(hostSupportEnds ? { hostSupportEnds } : {}), ...(others?.length ? { others } : {}) });
  if (core.watchlistLive) send({ type: 'watchlist.live', ...core.watchlistLive() });
  // 沒有的也送：離線時清掉了，重新連上先清畫面。
  send({ type: 'holdings', state: options.holdings?.state() ?? null });
  // 送了，裝置才會來問：退回沒有這個功能的版本時不會一直等。
  if (options.analysis) send({ type: 'analysis', state: options.analysis.state() });

  return {
    id: options.id,
    deviceId: options.deviceId,
    stats: () => ({ queued: consumer.size, events: consumer.events, frontBytes, streams: subscribedStreams.size, held }),
    hold(on) {
      held = on;
      if (!on) pump();
    },
    sendControl: (message) => send(message),
    close,
  };
}

export type { WatchlistChange };
