// 裝置與伺服器之間的訊息與 JSON 回應的形狀（docs/tasks/skeleton.md 4a 第 4 點、第 5 段）。伺服器（apps/server/src/net/session.ts）
// 與網頁 App 共用這一份，兩邊的欄位才不會各寫各的。只有型別，沒有程式。
import type { Bar, Book, CorporateAction, InstrumentId, Micros, Snapshot, SourceStatus, Trade, TradingDay } from './types.ts';

// ---- 自選股（伺服器存在 userdata.sqlite，第 3 段）----

export interface WatchlistGroup {
  id: string;
  name: string;
  position: number;
  revision: number;
  items: InstrumentId[];
}

export interface Watchlist {
  format: number;
  /** 群組的增刪、排序每做一次加 1。 */
  groupsRevision: number;
  groups: WatchlistGroup[];
}

export type WatchlistCommand =
  | { op: 'add'; groupId: string; instrument: InstrumentId }
  | { op: 'remove'; groupId: string; instrument: InstrumentId }
  | { op: 'reorder'; groupId: string; revision: number; instruments: InstrumentId[] }
  | { op: 'createGroup'; groupId: string; name: string }
  | { op: 'renameGroup'; groupId: string; revision: number; name: string }
  /** revision 是使用者確認刪除時看到的那一版：之後另一台加減過股票、改過名，就擋下來（第一批 3b）。 */
  | { op: 'deleteGroup'; groupId: string; revision: number }
  | { op: 'reorderGroups'; revision: number; groupIds: string[] };

export type RejectCode =
  | 'badOpId' | 'badCommand' | 'unknownGroup' | 'groupExists' | 'badInstrument' | 'badName'
  | 'tooManyGroups' | 'tooManyItems' | 'staleRevision' | 'notSameItems';

export type CommandResult =
  | { ok: true; changedGroups: string[]; deletedGroups: string[]; groupsRevision: number }
  | { ok: false; code: RejectCode };

/** 推給所有連著的裝置的變動：改過的群組整個給、刪掉的給 id、群組的順序整份給。 */
export interface WatchlistChange {
  groupsRevision: number;
  order: string[];
  groups: WatchlistGroup[];
  deleted: string[];
}

// ---- HTTP 的 JSON 回應 ----

/** GET /api/instruments 的一檔：畫面要的名稱與價格的小數位數（不含當日的參考價，參考價在快照裡）。 */
export interface InstrumentInfo {
  instrument: InstrumentId;
  symbol: string;
  name: string;
  kind: string;
  priceDecimals: number;
  tickRule: string;
}

export interface InstrumentsResponse {
  tradingDay: TradingDay | null;
  instruments: InstrumentInfo[];
}

export interface ActionsResponse { actions: CorporateAction[] }

// ---- WebSocket ----

export type Purpose = 'viewing' | 'recent' | 'preload' | 'watchlist';
export interface StreamPosition { stream: string; generation: string; seq: number }

export type ServerMessage =
  | { type: 'hello'; protocol: number; tradingDay: TradingDay | null; now: Micros; source: SourceStatus['state'] | null; market: string | null }
  | { type: 'source'; state: SourceStatus['state'] }
  | { type: 'subscribed'; streams: StreamPosition[] }
  | { type: 'data'; stream: string; generation: string; data: Trade | Book | Bar | Snapshot | SourceStatus }
  | { type: 'reset'; stream: string; generation: string; seq: number }
  | { type: 'snapshot.version'; version: number; refreshedAt: Micros | null }
  | { type: 'mode'; instrument: InstrumentId; mode: string }
  | { type: 'market.state'; state: string }
  | { type: 'tradingDay'; tradingDay: TradingDay }
  | { type: 'corporateAction'; action: CorporateAction }
  | { type: 'watchlist.result'; opId: string; result: CommandResult }
  | { type: 'watchlist.change'; change: WatchlistChange }
  | { type: 'ping'; t: number }
  | { type: 'pong'; t: number | null; now: Micros }
  | { type: 'error'; code: string; message: string };

export type DeviceMessage =
  | { type: 'subscribe' | 'unsubscribe'; purpose: Purpose; instruments: InstrumentId[] }
  | { type: 'resume'; purpose: Purpose; instruments: InstrumentId[]; streams: StreamPosition[] }
  | { type: 'watchlist.command'; opId: string; command: WatchlistCommand }
  | { type: 'ping' | 'pong'; t: number };
