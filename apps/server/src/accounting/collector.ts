// 帳務每天的收集（docs/tasks/accounting.md 第 2 段）：開關、什麼時候跑、跑的過程、狀態與管理指令。該查什麼在 schedule.ts，怎麼查在 collect.ts。
// - 每半分鐘看一次「現在在哪一段、資料庫裡缺什麼」，缺的就跑：伺服器重開、斷電、當晚失敗，都是同一個算法補回來。
// - 一次收集：等看盤那支說還有連線可以用 → 開帳務的 shioaji → 查、存 → 關掉、登出、它的檔整個刪掉。和探針共用一把鎖，同時只有一支。
// - 設定（accounting/state.json）只有開關、失敗次數與代稱；真的帳號只在保管處。整個資料夾搬到別台時開關跟著搬，
//   但對照不會：在那台確認過是哪個帳戶以前不收集（accounts.ts）。
// - 任何錯誤都只讓這次收集失敗：不影響行情、不影響伺服器。log 只有事件、原因的代碼與個數。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ACCOUNTING_SECRETS, cleanupAccounting, openAccountingSession } from '@istock/adapter-sinopac';
import type { AccountingOpenFailure, AccountingSession, AccountingSessionOptions, LaunchStep } from '@istock/adapter-sinopac';
import { isSealed, lastGoodOf } from '@istock/accounting';
import type { AccountHoldings, AccountProgress, CurrentHoldings, SymbolFact, UserEdit } from '@istock/accounting';
import type { HoldingsRefresh, HoldingsState, Instrument, RefreshReason } from '@istock/model';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { Logger } from '../core/log.ts';
import type { Platform } from '../platform/index.ts';
import type { DelistedList } from '../sources/delisted.ts';
import { DATABASE_NAME, identitiesOf, knownAccounts, matchAccounts, readAccounts, sameAccount, saveAccount, SOURCE, typeOf, unconfirmed } from './accounts.ts';
import type { AccountVault, BrokerAccounts, KnownAccount, Selector } from './accounts.ts';
import { createCollect, isRefused, parseReply, PERISHABLE, runBackfill, Stop } from './collect.ts';
import type { Account, BackfillResult, Collect, FieldChange, StopReason } from './collect.ts';
import { accountingPlace, removeLeft, wait } from './command.ts';
import type { AccountingGate, MarketState } from './command.ts';
import { AccountingDbError, openAccountingDb } from './db.ts';
import type { AccountingDb, Aside, Books, DbCalls } from './db.ts';
import { dropFileKey, fileKey } from './file-key.ts';
import { ACCOUNTING_FOLDER, BACKED_UP_FILE, DATABASE_FILE, SETTINGS_FILE, TRANSFER_FOLDER } from './files.ts';
import { pastFacts } from './past.ts';
import { watchPauses } from './pauses.ts';
import type { Pauses } from './pauses.ts';
import { at, backfillNext, DAILY_FROM, dayOf, dueKinds, marketBy, nextTry, realizedRanges, recheckDue, retryAt, slotAt, usDay } from './schedule.ts';
import type { Attempts, Days, DueKind, Slot } from './schedule.ts';
import type { AccountType } from './shape.ts';
import { createTransfer } from './transfer.ts';

/** 沒收成的原因。前面幾種是這裡判斷的，其他的是開 shioaji 與查詢時的（accounting.ts、collect.ts）。 */
export type RunReason = 'ok' | 'some' | 'otherAccounts' | 'noAccounts' | 'accounts' | 'vault' | 'identity' | 'db' | 'error' | StopReason | AccountingOpenFailure;
type Tried = Attempts & { /** 代稱/哪一種 → 錯誤的代碼。 */ failed?: Record<string, string> };
interface LastRun { at: number; slot: string; reason: RunReason; detail?: string; seconds: number; requests: number; /** 這段時間（到登出後 30 秒）看盤那支斷了幾次。 */ marketDrops?: number; /** 這段時間伺服器的主執行緒停頓多久、在哪一步。 */ pauses?: Pauses }
interface Pressed { at: number; seconds: number; marketDrops: number; pauses: Pauses }
interface Saved {
  v: 1;
  on: boolean;
  /** 每一段（schedule.ts 的 Slot.id，往回補是「日子/backfill」）失敗幾次。 */
  tried: Record<string, Tried>;
  /** 價格寫法核對的結果。hold：不一樣，往回補停著等人看。 */
  checked?: boolean;
  hold?: boolean;
  /** 往回補被券商拒絕的：代稱 → 哪一個月、哪幾個晚上。換了月份就重新數。 */
  refused: Record<string, { month: string; days: string[] }>;
  /** 往回補一直停在同一個月的（不管哪一種錯）：代稱 → 哪一個月、哪幾個晚上、最近一次的原因。 */
  stuck: Record<string, { month: string; days: string[]; error: string }>;
  /** 一直沒回、卡住整次收集的「代稱/哪一種」，與補了還沒齊的明細：下一次排到最後，照卡住的先後輪流。 */
  stalled: string[];
  changes: (FieldChange & { day: string })[];
  /** 被限流的那天不再查。 */
  limited?: string;
  /** 收集時看盤斷線：哪一晚、幾次、幾點以前不再登入。每天的、往回補、可疑再查都看它。 */
  dropped?: { night: string; n: number; until: number };
  /** 按「更新」弄斷的：幾點以前按「更新」與收集都不再登入。 */
  quietUntil?: number;
  /** 按「更新」：哪一天、登入了幾次、看盤斷了幾次、被限流了沒。和收集的分開算。 */
  refresh?: { day: string; n: number; drops: number; limited?: boolean };
  /** 上一次按「更新」自己開一支查的（收集途中順便查的不算）：從準備到關好多久、看盤斷幾次、停頓多久。 */
  pressed?: Pressed;
  /** 登入後一個認得的帳戶都沒有。 */
  other?: boolean;
  /** 加密的帳務檔不見或壞了，什麼時候改用前一晚的。 */
  restored?: { at: number; why: 'missing' | 'damaged' };
  last?: LastRun;
}

const sameChange = (a: FieldChange, b: FieldChange) => a.type === b.type && a.kind === b.kind && a.field === b.field && a.why === b.why;

export interface CollectorServerOptions {
  dataDir: string;
  platform: Pick<Platform, 'preparePrivateDir' | 'pathKey' | 'accountingHost'>;
  /** 這個平台驗過帳務那支的下單鎖了沒；沒有就不收集。 */
  supported: boolean;
  vault(): AccountVault;
  log: Logger;
  gate: AccountingGate;
  /** 帳務那支說下單鎖沒開（它自己已經關掉、登出）。 */
  onUnlocked?: (() => void) | undefined;
  /** 上次留下的帳務 shioaji 清完了（探針的 begin）。 */
  ready(): Promise<void>;
  /** 看盤那支現在連著沒、從伺服器啟動到現在斷過幾次。沒連上就先等，收集途中斷了就停下來。 */
  market(): Pick<MarketState, 'connected' | 'drops'>;
  /** 看盤那支問到的：這個人現在在永豐那邊有幾條連線；問不到是 undefined。回報的數字可能少算，只當第一道，靠不住。 */
  connections(): Promise<number | undefined>;
  /** 行情那邊因為券商說超過限制而停著。 */
  marketLimited(): boolean;
  /** 台股、期貨、美股的交易日。 */
  days: { tw: Days; futures?: Days | undefined; us?: Days | undefined };
  instruments(): readonly Pick<Instrument, 'symbol' | 'venue' | 'name' | 'currency' | 'priceDecimals'>[];
  /** 官方的下市、下櫃清單；還沒抓過、兩個市場沒齊的是 undefined。 */
  delisted?: (() => DelistedList | undefined) | undefined;
  nowMs?: (() => number) | undefined;
  /** 測試換掉。 */
  session?: Partial<AccountingSessionOptions> | undefined;
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  tickMs?: number | undefined;
  /** 往回補幾年；沒給是 BACKFILL_YEARS。 */
  backfillYears?: number | undefined;
}
/** 給庫存的服務（holdings.ts）看的。 */
export interface HoldingsView extends Pick<HoldingsState, 'notCovered' | 'collecting' | 'problem' | 'refresh'> { accounts: readonly AccountHoldings[] }
export interface HoldingsSource {
  /** 這台真的對得到帳戶的那幾個代稱的庫存；代稱要先確認、資料刪掉了是空的。沒有帳務資料也沒有金鑰是 undefined。 */
  view(): HoldingsView | undefined;
  /** 有新的、清掉了、「更新」的狀態變了。 */
  onChange(fn: () => void): void;
  /** 按「更新」、取消排著的。不能按的時候什麼都不做，原因在 view() 的 refresh。 */
  refresh(): void;
  cancel(): void;
}
/** 給交易分析的（../analysis/service.ts）：只有這台確認過是哪個帳戶的。 */
export interface BooksSource {
  /** 最近一次讀好的，留在記憶體：開檔的時候（收集、按「更新」、存設定、伺服器剛開）順便讀。沒有證券帳戶的帳務、還沒確認、刪掉了是 undefined；problem 是帳務檔打不開。 */
  view(): { books?: Books | undefined; problem?: 'database' } | undefined;
  /** 有新的、清掉了、打不開。 */
  onChange(fn: () => void): void;
  /** 現在就打開來讀一次（analysis-status）。要排隊：正在查、還沒確認時丟 AdminError。 */
  read(): Promise<void>;
  /** 存一次使用者自己寫的。收集正開著檔的時候就寫進那一份，別的在用就等它用完；存好、view 換成新的才回來。 */
  write(edit: UserEdit): Promise<DbCalls['edit']['result']>;
}
export interface AccountingCollector {
  holdings: HoldingsSource;
  books: BooksSource;
  commands: Record<string, AdminCommand>;
  /** 伺服器起來了：開始看時間。 */
  begin(): void;
  close(): Promise<void>;
  /** 停下正在查的、登出（不再准許用帳務的金鑰時）；沒在查就不動。最多等 CLOSE_MS。 */
  halt(): Promise<void>;
  /** 看一次現在該不該跑（測試直接叫）；跑的話等它跑完。 */
  tick(): Promise<void>;
}

const MINUTE = 60_000;
const TICK_MS = 30_000;
/** 💡 券商那邊已經有這麼多條連線就先不開（一個人最多 5 條）；隔多久再看。 */
const MAX_CONNECTIONS = 4;
const CONNECTIONS_WAIT_MS = 5 * MINUTE;
/** 💡 伺服器剛開的這段時間，問不到看盤那支有幾條連線就先等（它正在登入，舊的連線也可能還沒退）；過了還問不到就照跑。 */
const MARKET_START_MS = 5 * MINUTE;
/** 💡 收集時看盤那支斷線了：至少隔多久才再登入；同一晚斷了幾次就不再試（可能是我們每次登入都把它擠掉）。 */
const MARKET_DROPPED_MS = 15 * MINUTE;
const MARKET_DROPPED_MAX = 3;
/** 💡 按「更新」：隔多久才能再按、一天最多幾次、看盤斷了幾次當天就不能再按、收集正在跑時最多排多久、多久看一次看盤斷了沒。 */
const REFRESH_EVERY_MS = MINUTE;
const REFRESH_MAX = 20;
const REFRESH_DROPS = 2;
const REFRESH_WAIT_MS = 2 * MINUTE;
const REFRESH_WATCH_MS = 500;
/** 整理層還沒做的帳戶種類：合計裡沒有它們。 */
const NOT_COVERED = [{ type: 'F', name: 'futures' }, { type: 'H', name: 'foreign' }] as const;
const DB_RETRY_MS = 5 * MINUTE;
/** 要存使用者寫的、帳務檔正在用：多久看一次用完了沒。 */
const WRITE_WAIT_MS = 200;
/** 寫好了、但檔正要關掉或正在重算，讀不到新的：最多再看幾次。 */
const WRITE_READS = 300;
/** 登出後多久看連線退回去了沒。 */
const CONNECTIONS_AFTER_MS = 30_000;
/** 💡 往回補一個晚上最多跑多久、失敗了最多試幾次、隔多久、同一個月幾天都被拒絕就當成券商不給更早的。 */
const BACKFILL_MS = 60 * MINUTE;
const BACKFILL_TRIES = 3;
const BACKFILL_WAIT_MS = 20 * MINUTE;
const REFUSED_DAYS = 3;
const KEEP_TRIED = 200;
/** 伺服器停下時最多等多久（和探針一樣）。 */
const CLOSE_MS = 12_000;
/** 換電腦確認時，查到的帳戶清單留多久。 */
const CONFIRM_MS = 10 * MINUTE;

export interface AccountStatus {
  alias: string; type: AccountType;
  lastAt: number | undefined;
  /** 每一種存了幾天、最後是哪一天。 */
  kinds: { kind: DueKind; days: number; last: string | undefined }[];
  /** 缺的日子（只數證券與期貨帳戶：複委託照美股的日子，台股休市那幾天本來就查不到；最近的在前面，最多 20 天），與一共幾天。 */
  missing: { day: string; kinds: { kind: DueKind; reason: string }[] }[];
  missingDays: number;
  /** 已實現查過的範圍：從哪天到哪天沒有洞；gap 是後面還有沒查的。 */
  realized: { from: string; through: string; gap: boolean } | undefined;
  /** stuck：好幾晚都停在同一個月，stuckBy 是原因。 */
  backfill: 'done' | 'limit' | 'stuck' | 'more' | 'none';
  stuckBy: string | undefined;
  /** 查得到的最早平倉在哪一年。 */
  firstCloseYear: string | undefined;
  /** 最近一次每天的收集，哪幾種沒查到、為什麼。 */
  failing: { kind: DueKind; reason: string }[];
  suspicious: number; missingLots: number; unknownVenue: number; unreadable: number;
  checks: AccountProgress['checks']; clues: AccountProgress['clues'];
}
export interface CollectStatus {
  supported: boolean; on: boolean; hasKey: boolean;
  /** 設定檔讀不懂（當成關著）。 */
  broken: boolean;
  running: { progress: string; seconds: number } | undefined;
  /** 該跑、但先等著的原因。 */
  waiting: 'connections' | 'market' | 'probe' | 'marketLimited' | undefined;
  limited: boolean;
  /** 收集時看盤斷了太多次，這一晚不再登入。 */
  droppedOut: boolean;
  /** 要先確認的代稱；other 是登入後看到的帳戶都不認得。 */
  confirm: string[]; other: boolean;
  hold: boolean; prices: BackfillResult['prices'];
  /** 最近一次往回補為什麼停下來；補完了、時間到了的不算。 */
  backfillError: string | undefined;
  changes: Saved['changes'];
  last: LastRun | undefined;
  pressed: Pressed | undefined;
  /** 下一次什麼時候。 */
  next: number | undefined;
  /** 資料庫打不開的代碼。 */
  dbError: string | undefined;
  file: { bytes: number; sealed: boolean } | undefined;
  /** 上次把備份交給另一台（毫秒）；沒有過是 undefined。 */
  backedUp: number | undefined;
  /** 這台是一直開著的主機：備份在另一台，太久沒備份要說。 */
  host: boolean;
  restored: Saved['restored'];
  /** 退回上一版時換下來的，裡面有現在沒有的查詢，或讀不了。 */
  asides: Aside[];
  accounts: AccountStatus[];
  /** 登入時看得到、但一次都還沒查到的帳戶。 */
  notYet: { alias: string; type: AccountType }[];
}
export interface ConfirmStatus {
  running: boolean; progress?: string | undefined; error?: string | undefined;
  /** 已經對好的。 */
  mapped: { alias: string; type: AccountType; tail: string | undefined }[];
  /** 要對的代稱，與券商那邊的帳戶（tail 是帳號最後兩碼）。 */
  aliases: { alias: string; type: AccountType }[];
  choices: { n: number; type: AccountType; tail: string }[];
  /** 拿到帳戶清單了（全部都對好了的話，choices 是空的）。 */
  listed: boolean;
}

export function createAccountingCollector(options: CollectorServerOptions): AccountingCollector {
  const { log } = options;
  const nowMs = options.nowMs ?? Date.now;
  const sleep = options.sleep ?? wait;
  const dir = join(options.dataDir, ACCOUNTING_FOLDER);
  const dbFile = join(dir, DATABASE_FILE);
  const stateFile = join(dir, SETTINGS_FILE);
  const { shioajiDir, scratchDir } = accountingPlace(options.dataDir, options.platform);
  const { tw, futures, us } = options.days;

  // ---- 設定 ----
  let broken = false;
  const fresh = (): Saved => ({ v: 1, on: false, tried: {}, refused: {}, stuck: {}, stalled: [], changes: [] });
  const load = (): Saved => {
    if (!existsSync(stateFile)) return fresh();
    try {
      const value = JSON.parse(readFileSync(stateFile, 'utf8')) as Saved;
      if (value.v === 1 && typeof value.on === 'boolean') return { ...fresh(), ...value };
    } catch { /* 看不懂：當成關著，狀態會說 */ }
    broken = true;
    log.warn('accounting.state-unreadable');
    return fresh();
  };
  let saved = load();
  const prepare = (path: string) => { if (!existsSync(path)) { mkdirSync(path, { recursive: true }); options.platform.preparePrivateDir(path); } };
  const save = () => {
    prepare(dir);
    const kept = Object.entries(saved.tried).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, KEEP_TRIED);
    saved = { ...saved, tried: Object.fromEntries(kept) };
    // flush：寫進硬碟才換名，斷電不會留下空的檔。
    writeFileSync(`${stateFile}.tmp`, JSON.stringify(saved), { flush: true });
    renameSync(`${stateFile}.tmp`, stateFile);
    broken = false;
  };

  // ---- 狀態 ----
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let job: { progress: string; startedAt: number; stop: AbortController; done: Promise<void> } | undefined;
  let waiting: { reason: NonNullable<CollectStatus['waiting']>; until: number } | undefined;
  let progress: AccountProgress[] | undefined;
  /** 這份資料庫最早一次查詢的編號；和 progress 一起讀。 */
  let first: string | undefined;
  /** 兩邊的價格寫法，每次重算之後比的：只寫進狀態，要不要停著往回補看 saved.hold。 */
  let prices: BackfillResult['prices'];
  let dbRetryAt = 0;
  let beganAt: number | undefined;
  let dbError: string | undefined;
  let asides: Aside[] = [];
  let pending: { at: number; selectors: Selector[] } | undefined;
  let confirmError: string | undefined;
  /** 每個帳戶現在的庫存；和 progress 一起讀。 */
  let current: CurrentHoldings | undefined;
  /** 給交易分析的；和 current 一樣，檔開著的時候讀。due：帳戶的對照改了，或上次沒讀成，下次看時間時補。 */
  let books: Books | undefined;
  let booksDue = false;
  /** 讀不出來的，什麼時候再試；讀得出來是 undefined。 */
  let booksRetryAt: number | undefined;
  /** 收集或「更新」正開著的那一份：這時要存使用者寫的，寫進這一份就好。 */
  let live: AccountingDb | undefined;
  const listeners = new Set<() => void>();
  const changed = () => { for (const fn of listeners) fn(); };
  /** 補過的是哪一份下市清單：換了一份，沒有人用資料庫時再補一次。 */
  let pastFrom: DelistedList | undefined;
  const isTw = ({ venue }: { venue: string }) => venue === 'TWSE' || venue === 'TPEX';
  /** 下市清單。每日的商品清單還沒有台股時先不給：還在的會被當成下市。 */
  const delisted = () => { const list = options.delisted?.(); return list && options.instruments().some(isTw) ? list : undefined; };
  /** 現在買賣得到的代號是什麼；only 是只要這幾個。 */
  const listedFacts = (only?: ReadonlySet<string>): SymbolFact[] => {
    const observed = { observedDay: dayOf(nowMs()), observedAt: Math.round(nowMs() * 1000) };
    return options.instruments().filter((i) => isTw(i) && (!only || only.has(i.symbol)))
      .map((i) => ({ source: SOURCE, symbol: i.symbol, venue: i.venue, name: i.name, currency: i.currency, priceDecimals: i.priceDecimals, quantityDecimals: 0, multiplier: 1, ...observed }));
  };
  /** 以前買賣過、已經下市的，照官方的清單認市場；上次商品清單沒載完整而沒認到的也一起補。認不出來不影響別的。 */
  const fillPast = async (db: AccountingDb) => {
    const list = delisted();
    if (!list) return;
    pastFrom = list;
    const listed = listedFacts();
    try { await db.call('past', { past: pastFacts(list, new Set(listed.map((f) => f.symbol)), Math.round(nowMs() * 1000)), listed }); } catch (error) { log.warn('accounting.past-failed', { code: codeOf(error) }); }
  };

  const hasKey = () => !!options.vault().get(ACCOUNTING_SECRETS.apiKey) && !!options.vault().get(ACCOUNTING_SECRETS.secretKey);
  const mapped = () => knownAccounts(options.vault()).filter((k) => k.selector);
  const toConfirm = () => unconfirmed(options.vault(), progress ?? [], first);
  const readCurrent = async (db: AccountingDb) => {
    // 讀不出來只是畫面沒有庫存，不影響收集。
    try { current = await db.call('holdings', undefined); } catch (error) { current = undefined; log.warn('accounting.holdings-failed', { code: codeOf(error) }); }
    changed();
  };
  const readProgress = async (db: AccountingDb) => { ({ accounts: progress, first, prices } = await db.call('progress', undefined)); await readCurrent(db); };
  /** shared：收集或「更新」開著的那一份，讀到一半可能被它關掉，那不算讀不出來。 */
  const readBooks = async (db: AccountingDb, shared = false) => {
    // 收集被停在中間的，還不知道有哪些帳戶：留著上一份。
    if (!progress) { booksDue = true; return; }
    const accounts = mapped().filter((k) => k.type === 'S' && progressOf(k.alias)).map((k) => k.alias);
    try {
      books = accounts.length ? await db.call('books', { accounts }) : undefined;
      booksDue = false;
      booksRetryAt = undefined;
    } catch (error) {
      booksDue = true;
      if (shared && live !== db) return;
      booksRetryAt = nowMs() + DB_RETRY_MS;
      log.warn('accounting.books-failed', { code: codeOf(error) });
    }
    changed();
  };
  const noBooks = () => { books = undefined; booksDue = false; booksRetryAt = undefined; };
  const progressOf = (alias: string) => progress?.find((p) => p.account === alias);
  const codeOf = (error: unknown): string => (error instanceof AccountingDbError ? error.code : 'error');

  const backedUp = (): number | undefined => { try { return Number(readFileSync(join(dir, BACKED_UP_FILE), 'utf8')) || undefined; } catch { return undefined; } };
  /** 打不開：過一會兒看時間時再試，不用等下一次收集或有人按。 */
  const cannotOpen = (code: string) => { dbError = code; dbRetryAt = nowMs() + DB_RETRY_MS; };
  /** 打開資料庫的地方只有這裡，而且一次只有一個（readDb 與 start 排隊）：加密的檔放在記憶體，兩份都存就會互相蓋掉。 */
  const openDb = async (): Promise<AccountingDb> => {
    const db = await openAccountingDb(dbFile, options.platform.preparePrivateDir, await fileKey(options.vault(), dir, dbFile, options.platform.accountingHost !== undefined));
    dbError = undefined;
    dbRetryAt = 0;
    if (db.recovered) {
      log.warn('accounting.db-restored', { why: db.recovered });
      saved.restored = { at: nowMs(), why: db.recovered };
      // 記不下來不影響這一次：資料庫已經換好了。
      try { save(); } catch { log.warn('accounting.restored-unsaved'); }
    }
    await fillPast(db);
    return db;
  };
  /** 從資料庫算進度。還沒有資料庫就是空的。 */
  let reading: Promise<void> | undefined;
  const readDb = () => (reading ??= (async () => {
    let db: AccountingDb | undefined;
    try {
      if (existsSync(dbFile) || existsSync(lastGoodOf(dbFile))) { db = await openDb(); await readProgress(db); await readBooks(db); asides = await db.call('aside', undefined); } else { progress = []; first = prices = undefined; asides = []; current = undefined; dbError = undefined; noBooks(); changed(); }
    } catch (error) {
      cannotOpen(codeOf(error));
      changed();
      log.warn('accounting.db-failed', { code: dbError });
    } finally { await db?.close(); reading = undefined; }
  })());

  // ---- 這一段該做什麼 ----
  const refusedOut = (alias: string) => (saved.refused[alias]?.days.length ?? 0) >= REFUSED_DAYS;
  /** 好幾個晚上都停在同一個月，也不是明確拒絕（例如一直沒回、500）：不再為它另外登入，只在每天的那一次順便試。補過去了就不算。回最近一次的原因。 */
  const stuckBy = (alias: string): string | undefined => {
    const at = saved.stuck[alias];
    return at && at.days.length >= REFUSED_DAYS && backfillNext(progressOf(alias)?.realized, options.backfillYears)?.from.slice(0, 7) === at.month ? at.error : undefined;
  };
  /** 今晚的那一次沒走到往回補的（卡在別的），還是要另外登入試一次。 */
  const noMore = (slot: Slot, alias: string) => refusedOut(alias) || (saved.tried[`${slot.day}/backfill`] !== undefined && stuckBy(alias) !== undefined);
  const wantsBackfill = (slot: Slot) => !saved.hold && !!progress?.some((p) => mapped().some((k) => k.alias === p.account) && !noMore(slot, p.account) && backfillNext(p.realized, options.backfillYears));
  /** 這一段再試也一樣的：登入後沒看到那個帳戶；期貨與複委託被券商明確拒絕（例如沒簽同意書）。不然每天白登入好幾次。 */
  const hopeless = (key: string, error: string) => error === 'notListed' || (typeOf(key.slice(0, key.indexOf('/'))) !== 'S' && isRefused(error));
  /** 這一段還缺、而且還值得再試的。listed：這次登入看得到這個帳戶，先前沒看到的不算。 */
  const openKinds = (slot: Slot, alias: string, type: AccountType, now: number, listed = false): DueKind[] => {
    const failed = saved.tried[slot.id]?.failed ?? {};
    return dueKinds(slot, type, progressOf(alias), now, us).filter((kind) => { const error = failed[`${alias}/${kind}`] ?? ''; return (listed && error === 'notListed') || !hopeless(`${alias}/${kind}`, error); });
  };
  const anyOpen = (slot: Slot, now: number) => { const known = mapped(); return known.length ? known.some((a) => openKinds(slot, a.alias, a.type, now).length > 0) : slot.kind !== 'close'; };
  /** 可疑的、已經隔夠久、可以再查一次的。 */
  const recheckNow = (slot: Slot, alias: string, now: number) => { const r = recheckDue(slot, progressOf(alias), slot.kind === 'close' ? saved.tried[slot.id]?.rechecks ?? 0 : (saved.tried[`${slot.day}/daily`]?.rechecks ?? 0) + (saved.tried[`${slot.day}/late`]?.rechecks ?? 0)); return r && now >= r.at ? r.list : []; };
  /** 今晚還可以往回補嗎：每天的那一次順便補的，也算在同一個次數裡。 */
  const backfillOpen = (slot: Slot, now: number) => { const back = saved.tried[`${slot.day}/backfill`]; return !back || (back.n < BACKFILL_TRIES && now >= back.nextAt); };
  interface Plan { slot: Slot; what: 'collect' | 'backfill'; /** 有要再查一次的可疑。 */ recheck: boolean }
  const planOf = (now: number): Plan | undefined => {
    const slot = slotAt(now, tw, futures);
    if (!slot) return undefined;
    const recheck = mapped().some((a) => recheckNow(slot, a.alias, now).length > 0);
    // 第一次還不知道有哪些帳戶：晚上登入了才知道（anyOpen）。
    const next = nextTry(slot, saved.tried[slot.id]);
    if (recheck || (next !== undefined && now >= next && anyOpen(slot, now))) return { slot, what: 'collect', recheck };
    if (slot.kind === 'close' || !wantsBackfill(slot)) return undefined;
    return backfillOpen(slot, now) ? { slot, what: 'backfill', recheck: false } : undefined;
  };

  const nightOf = (slot: Slot) => (slot.kind === 'close' ? slot.id : slot.day);
  const marketHit = (slot: Slot) => {
    const night = nightOf(slot);
    saved.dropped = { night, n: (saved.dropped?.night === night ? saved.dropped.n : 0) + 1, until: nowMs() + MARKET_DROPPED_MS };
    log.warn('accounting.market-dropped', { times: saved.dropped.n });
  };
  /** 這一晚斷太多次，不再登入。 */
  const droppedOut = (slot: Slot) => saved.dropped?.night === nightOf(slot) && saved.dropped.n >= MARKET_DROPPED_MAX;

  /** 先等一下。整段都在等的，那一天缺的原因就是它。 */
  const waitFor = (reason: NonNullable<CollectStatus['waiting']>, ms: number, { slot, what }: Plan) => {
    waiting = { reason, until: nowMs() + ms };
    if (what !== 'collect' || saved.tried[slot.id]) return;
    saved.tried[slot.id] = { n: 0, nextAt: 0, reason };
    save();
  };

  // ---- 跑 ----
  const links = (signal: AbortSignal) => new Promise<number | undefined>((resolve) => {
    const stop = () => resolve(undefined);
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    options.connections().then(resolve, stop).finally(() => signal.removeEventListener('abort', stop));
  });
  const open = async (signal: AbortSignal, onStep?: (step: LaunchStep) => void): Promise<{ ok: true; session: AccountingSession } | { ok: false; reason: RunReason; detail?: string }> => {
    prepare(shioajiDir);
    if (scratchDir) prepare(scratchDir);
    const opened = await openAccountingSession({ secret: (name) => options.vault().get(name), dir: shioajiDir, scratchDir, today: () => dayOf(nowMs()), log, signal, parse: parseReply, onStep, ...options.session });
    if (opened.ok) {
      signal.addEventListener('abort', () => { void opened.session.close(); }, { once: true });
      return opened;
    }
    if (opened.reason === 'unlocked') options.onUnlocked?.();
    return { ok: false, reason: opened.reason, ...(opened.exit?.kinds.length ? { detail: opened.exit.kinds.join('、') } : {}) };
  };
  /** 查不到是 undefined；limited 是券商說太快了：當天不能再登入。 */
  const accountList = async (session: AccountingSession): Promise<BrokerAccounts | 'limited' | undefined> => {
    const got = await session.client.get<unknown>('/api/v1/auth/accounts');
    if (got.ok) return readAccounts(got.value);
    return got.error.kind === 'http' && got.error.status === 429 ? 'limited' : undefined;
  };

  const collectFor = (session: AccountingSession, db: AccountingDb, accounts: readonly Account[], people: BrokerAccounts['people'], signal: AbortSignal, rest: { marketDropped(): boolean; keep(kind: string): boolean; stalled: ReadonlySet<string>; between?: () => Promise<void> }): Collect => {
    const seen = new Set<string>();
    return createCollect({
      client: session.client, db, identities: identitiesOf(accounts, people), alive: session.alive, signal, now: nowMs, sleep, ...rest,
      firstId: async () => {
        if (first !== undefined) return undefined;
        const id = randomUUID();
        await options.vault().set(DATABASE_NAME, id);
        first = id;
        return id;
      },
      onCodes: async (codes) => {
        const fresh = new Set(codes.filter((c) => !seen.has(c)));
        if (!fresh.size) return;
        for (const c of fresh) seen.add(c);
        const facts = listedFacts(fresh);
        if (facts.length) await db.call('symbols', { facts });
      },
    });
  };

  interface Outcome { reason: RunReason; detail?: string; requests: number; failed: Record<string, string>; /** 登入後看得到的帳戶、查成功的「代稱/哪一種」。 */ listed?: readonly string[]; fine?: ReadonlySet<string>; backfill?: BackfillResult | undefined }
  const work = async ({ slot, what }: Plan, session: AccountingSession, db: AccountingDb, signal: AbortSignal, marketDropped: () => boolean, say: (text: string) => void): Promise<Outcome> => {
    const none = { requests: 0, failed: {} };
    say('查帳戶');
    const list = await accountList(session);
    if (!list || list === 'limited') return { ...none, reason: signal.aborted ? 'cancelled' : list ?? 'accounts' };
    let matched;
    try { matched = await matchAccounts(options.vault(), list.selectors, (progress ?? []).map((p) => p.account)); } catch { return { ...none, reason: 'vault' }; }
    if (!matched.ok) { if (matched.reason === 'otherAccounts') saved.other = true; return { ...none, reason: matched.reason }; }
    const { accounts } = matched;
    const stalled = new Set(saved.stalled);
    // 庫存平常隔天早上還補得到；期貨那一段沒有下一次，同一晚第二次斷線時也不能再指望下一次。
    const lastChance = slot.kind === 'close' || saved.dropped?.night === nightOf(slot);
    const keep = (kind: string) => PERISHABLE.has(kind) || (kind === 'positions' && lastChance);
    const collect: Collect = collectFor(session, db, accounts, list.people, signal, { marketDropped, keep, stalled, between: () => refreshBetween(collect, accounts, db) });
    const now = nowMs();
    for (const { alias, type } of what === 'collect' ? mapped() : []) {
      if (!accounts.some((a) => a.alias === alias)) for (const kind of openKinds(slot, alias, type, now)) collect.out.failed.set(`${alias}/${kind}`, 'notListed');
    }
    const outcome = (reason: RunReason, backfill?: BackfillResult): Outcome => {
      const { done, again, current, failed } = collect.out;
      const hung = (backfill?.stopped ?? reason) === 'timeout';
      // 看盤斷線、被「更新」弄停在這裡的，不是它查好了：卡住過的記號留著。
      const ended = backfill?.stopped ?? reason;
      const passed = ended === 'marketDropped' || ended === 'refresh' ? undefined : current;
      saved.stalled = [...saved.stalled.filter((k) => !done.has(k) && !again.has(k) && k !== passed), ...[...again].filter((k) => k !== current), ...(hung ? [current] : [])];
      if (hung && !backfill) failed.set(current, 'timeout');
      // 這次看過的種類以這次為準：修好了、券商改回來了就不再列。
      const old = saved.changes;
      const found = [...collect.out.changes.values()];
      saved.changes = [
        ...old.filter((c) => !collect.out.checked.has(`${c.type}.${c.kind}`) && !found.some((f) => sameChange(f, c))),
        ...found.map((f) => ({ ...f, day: old.find((c) => sameChange(f, c))?.day ?? dayOf(nowMs()) })),
      ];
      return { reason, requests: collect.out.requests, failed: Object.fromEntries(failed), listed: accounts.map((a) => a.alias), fine: collect.out.fine, backfill };
    };
    let backfill: BackfillResult | undefined;
    try {
      if (what === 'collect') {
        // 卡住過的排到全部的最後，照卡住的先後一種一種輪流：最近才卡住的最後問，它再卡住，別的也已經存好了。
        const turns = [
          ...accounts.map((account) => ({ account, only: undefined as string | undefined })),
          ...saved.stalled.flatMap((key) => accounts.filter((a) => key.startsWith(`${a.alias}/`)).map((account) => ({ account, only: key.slice(account.alias.length + 1) }))),
        ];
        let dropped: Stop | undefined;
        for (const { account, only } of turns) {
          const now = nowMs();
          const kinds = openKinds(slot, account.alias, account.type, now, true).filter((kind) => (only === undefined ? !stalled.has(`${account.alias}/${kind}`) : kind === only));
          if (only !== undefined && !kinds.length) continue;
          say(`${account.alias}：每天的`);
          try {
            await collect.daily(slot, account, kinds, realizedRanges(now, tw, progressOf(account.alias)?.realized?.next), us ? usDay(now, us) : undefined, only !== undefined || dropped ? [] : recheckNow(slot, account.alias, now));
          } catch (error) {
            // 看盤斷線了：別的帳戶也先查完補不回來的，再停。
            if (!(error instanceof Stop) || error.reason !== 'marketDropped') throw error;
            dropped = error;
          }
        }
        if (dropped) throw dropped;
      }
      say('整理');
      await db.call('rebuild', undefined);
      await readProgress(db);
      if (slot.kind !== 'close' && !saved.hold && backfillOpen(slot, nowMs())) {
        backfill = await runBackfill({
          collect, db, signal, accounts, stalled, progress: progress ?? [], now: nowMs, checked: saved.checked === true, finished: what === 'backfill' ? (alias) => noMore(slot, alias) : refusedOut, progressText: say, years: options.backfillYears,
          until: Math.min(nowMs() + BACKFILL_MS, slot.until - 15 * MINUTE),
        });
      }
      // 每天的都查到了，只有往回補斷掉：這一次算成功，往回補自己記（被限流的，兩種都停）。
      return outcome(backfill?.stopped && (what === 'backfill' || backfill.stopped === 'limited') ? backfill.stopped : 'ok', backfill);
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      return outcome(error.reason, backfill);
    } finally {
      // 查到一半停下來的也重算：已經存的看得到，下一次從資料庫算缺什麼。伺服器要停的不等，下次打開時會重算。
      progress = undefined;
      if (!signal.aborted) { await db.call('rebuild', undefined); await fillPast(db); await readProgress(db); }
    }
  };

  /** 跑完之後記下：還缺就等一下再試，不缺就清掉失敗次數。 */
  const settle = ({ slot, what, recheck }: Plan, outcome: Outcome) => {
    const now = nowMs();
    const { reason, failed, listed, fine, backfill } = outcome;
    if (reason === 'limited') saved.limited = dayOf(now);
    // 查到了的，先前記的原因拿掉（往回補時補齊的也算）。
    const kept = saved.tried[slot.id]?.failed;
    if (kept) for (const key of fine ?? []) delete kept[key];
    if (what === 'collect') {
      const before = saved.tried[slot.id];
      const rechecks = (before?.rechecks ?? 0) + (recheck && reason !== 'marketDropped' && reason !== 'refresh' ? 1 : 0);
      // 這次沒查成功的原因都留著：再試也一樣的，這一段才不會又去試；過了時間不再問的，狀態才寫得出來。
      const all = { ...Object.fromEntries(Object.entries(before?.failed ?? {}).filter(([key, error]) => !(error === 'notListed' && listed?.includes(key.slice(0, key.indexOf('/')))))), ...failed };
      saved.tried[slot.id] = { n: 0, nextAt: now + MINUTE, reason, rechecks, ...(Object.keys(all).length ? { failed: all } : {}) };
      if (anyOpen(slot, now)) {
        // 被「更新」弄停的，不算這一段失敗：晚一點照樣補。
        const n = (before?.n ?? 0) + (reason === 'refresh' ? 0 : 1);
        Object.assign(saved.tried[slot.id]!, { n, nextAt: retryAt(slot.kind, Math.max(n, 1), now), reason: reason === 'ok' ? 'some' : reason });
      }
    }
    if (backfill) {
      // 證券停在同一個月被跳過的，還沒核對完。
      const all = backfill.end === 'done' && !mapped().some((a) => a.type === 'S' && stuckBy(a.alias) !== undefined);
      if (backfill.prices && backfill.end !== 'prices' && (backfill.prices.same > 0 || all)) saved.checked = true;
      if (backfill.end === 'prices') saved.hold = true;
      for (const { alias, month, error, lots } of backfill.failed) {
        // 被限流、看盤斷線不是那個月的問題。
        if (lots || error === 'limited' || error === 'marketDropped') continue;
        const nights = (old: { month: string; days: string[] } | undefined) => [...new Set([...(old?.month === month ? old.days : []), slot.day])];
        saved.stuck[alias] = { month, days: nights(saved.stuck[alias]), error };
        if (isRefused(error)) saved.refused[alias] = { month, days: nights(saved.refused[alias]) };
      }
    }
    if (backfill || what === 'backfill') {
      const id = `${slot.day}/backfill`;
      const n = (saved.tried[id]?.n ?? 0) + ((backfill?.stopped ?? reason) === 'refresh' ? 0 : 1);
      // 時間到了的，今晚就到這裡。
      saved.tried[id] = { n: backfill?.end === 'later' ? BACKFILL_TRIES : n, nextAt: now + BACKFILL_WAIT_MS, reason: backfill?.stopped === 'refresh' ? 'refresh' : backfill ? backfill.failed[0]?.error ?? backfill.end : reason };
    }
  };

  const run = async (plan: Plan, signal: AbortSignal, say: (text: string) => void): Promise<void> => {
    const began = performance.now();
    const startedAt = nowMs();
    const before = await links(signal);
    if (signal.aborted) return;
    if (!options.market().connected && startedAt < marketBy(plan.slot)) { waitFor('market', MINUTE, plan); return; }
    if (before === undefined && beganAt !== undefined && startedAt - beganAt < MARKET_START_MS) { waitFor('market', MINUTE, plan); return; }
    if (before !== undefined && before >= MAX_CONNECTIONS) { waitFor('connections', CONNECTIONS_WAIT_MS, plan); log.info('accounting.collect-wait', { reason: 'connections' }); return; }
    let outcome: Outcome = { reason: 'error', requests: 0, failed: {} };
    let db: AccountingDb | undefined;
    let session: AccountingSession | undefined;
    let blocked = false;
    const { drops } = options.market();
    const dropped = () => options.market().drops - drops;
    const pauses = watchPauses();
    try {
      say('打開資料庫');
      db = live = await openDb();
      await readProgress(db);
      // 檔案可能在上次看過之後被換掉：登入以前再確認一次是不是同一份。
      blocked = toConfirm().length > 0;
      say('啟動帳務的 shioaji、登入');
      const opened = blocked ? { ok: false as const, reason: 'cancelled' as const } : await open(signal, pauses.step);
      pauses.step('query');
      if (opened.ok) { session = opened.session; outcome = await work(plan, session, db, signal, () => dropped() > 0, say); } else outcome = { ...outcome, reason: opened.reason, ...('detail' in opened && opened.detail ? { detail: opened.detail } : {}) };
    } catch (error) {
      if (error instanceof AccountingDbError) { cannotOpen(error.code); outcome = { ...outcome, reason: 'db', detail: error.code }; }
      // 只記種類：訊息可能帶內容。
      else log.warn('accounting.collect-error', { name: error instanceof Error ? error.name : 'unknown' });
    } finally {
      if (dropped() > 0) marketHit(plan.slot);
      say('關掉帳務的 shioaji、登出');
      pauses.step('close');
      await session?.close();
      if (!(await removeLeft(shioajiDir, scratchDir))) log.warn('accounting.remove-failed');
      if (db) await readBooks(db);
      live = undefined;
      await db?.close();
      pauses.stop();
    }
    if (blocked) return;
    // 伺服器要停、使用者關掉的，不算失敗：下次重新算缺什麼。
    if (!(signal.aborted && outcome.reason !== 'ok')) settle(plan, outcome);
    if (session && !signal.aborted) {
      say('看永豐那邊的連線退回去了沒');
      await sleep(CONNECTIONS_AFTER_MS, signal);
      const after = await links(signal);
      if (before !== undefined && after !== undefined && after > before) log.warn('accounting.connections-left', { before, after });
    }
    const seconds = Math.round((performance.now() - began) / 1000);
    saved.last = { at: startedAt, slot: plan.what === 'backfill' ? `${plan.slot.day}/backfill` : plan.slot.id, reason: signal.aborted ? 'cancelled' : (plan.what === 'collect' ? saved.tried[plan.slot.id]?.reason as RunReason | undefined : undefined) ?? outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}), seconds, requests: outcome.requests, marketDrops: dropped(), pauses: pauses.seen };
    log.info('accounting.collect', { slot: saved.last.slot, reason: saved.last.reason, requests: outcome.requests, failed: Object.keys(outcome.failed).length, backfill: outcome.backfill?.end ?? null, seconds, marketDrops: dropped(), pauseMs: pauses.seen.max });
    save();
  };

  /** 開始一件背景的工作（收集、或換電腦確認時的登入）。同時只有一件，和探針共用一把鎖。 */
  const start = (fn: (signal: AbortSignal, say: (text: string) => void) => Promise<void>): Promise<void> => {
    const stop = new AbortController();
    const mine = { progress: '準備', startedAt: performance.now(), stop, done: Promise.resolve() };
    job = mine;
    options.gate.holder = 'collect';
    mine.done = (async () => {
      try {
        await options.ready();
        await reading;
        if (!stop.signal.aborted) await fn(stop.signal, (text) => { mine.progress = text; });
      } catch (error) {
        log.warn('accounting.collect-error', { name: error instanceof Error ? error.name : 'unknown' });
      } finally { job = undefined; options.gate.holder = undefined; afterJob(); }
    })();
    return mine.done;
  };

  // ---- 按「更新」（第 3 段 3a 第 6 點）----
  // 沒有別的在跑：自己開一支帳務的 shioaji，只查庫存清單。收集正在跑：排隊，在兩份清單中間插進去（refreshBetween）。
  // 結果記在這裡，不碰收集的成功、失敗與次數；次數、斷線、限流也各算各的，只有「斷線之後多久不再登入」兩邊共用。
  let wanted: { at: number } | undefined;
  let refreshing = false;
  let pressedAt: number | undefined;
  let lastRefresh: HoldingsRefresh['last'] = null;
  /** 正在刪除，或好幾步的匯入做到一半：每一步之間也不能插進「更新」。 */
  let reserved = false;
  const reserve = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (reserved) throw new AdminError('正在刪除或匯入帳務：等它做完再試');
    reserved = true;
    changed();
    try { return await fn(); } finally { reserved = false; changed(); }
  };
  const quietUntil = () => Math.max(saved.quietUntil ?? 0, saved.dropped?.until ?? 0);
  const refreshToday = (): NonNullable<Saved['refresh']> => { const day = dayOf(nowMs()); return saved.refresh?.day === day ? saved.refresh : (saved.refresh = { day, n: 0, drops: 0 }); };
  const refreshed = (reason?: RefreshReason) => {
    wanted = undefined;
    refreshing = false;
    lastRefresh = { at: Math.round(nowMs() * 1000), ok: reason === undefined, ...(reason ? { reason } : {}) };
    // 馬上存：重開之後當天也不能再按。存不進去的，下一次存時一起。
    if (reason === 'limited') { refreshToday().limited = true; try { save(); } catch { log.warn('accounting.state-failed'); } }
    log.info('accounting.refresh', { reason: reason ?? 'ok' });
    changed();
  };
  /** 排太久還沒輪到：算沒查成，不佔著。 */
  const expireWanted = () => { if (wanted && nowMs() - wanted.at >= REFRESH_WAIT_MS) refreshed('busy'); };
  /** 要先確認才知道是誰的：不送、也不能更新。 */
  const hidden = () => saved.other === true || unconfirmed(options.vault(), progress ?? current?.accounts ?? [], first).length > 0;
  const refreshBlocked = (): HoldingsRefresh['blocked'] => {
    const now = nowMs();
    const today = refreshToday();
    const until = (reason: RefreshReason, ms: number) => ({ reason, until: Math.round(ms * 1000) });
    if (!options.supported) return { reason: 'unsupported' };
    if (!hasKey()) return { reason: 'noKey' };
    if (hidden()) return { reason: 'confirm' };
    if (today.limited || saved.limited === today.day || options.marketLimited()) return { reason: 'limited' };
    if (today.drops >= REFRESH_DROPS) return { reason: 'dropped' };
    if (now < quietUntil()) return until('dropped', quietUntil());
    if (today.n >= REFRESH_MAX) return { reason: 'daily' };
    if (!options.market().connected) return { reason: 'market' };
    if (reserved || (options.gate.holder && !job)) return { reason: 'busy' };
    if (pressedAt !== undefined && now < pressedAt + REFRESH_EVERY_MS) return until('recent', pressedAt + REFRESH_EVERY_MS);
    return null;
  };
  /** 查每個證券帳戶的庫存清單。一個帳戶沒查成，別的照樣換新的。 */
  const queryHoldings = async (collect: Collect, accounts: readonly Account[], db: AccountingDb): Promise<RefreshReason | undefined> => {
    const own = accounts.filter((a) => a.type === 'S');
    let reason: RefreshReason | undefined = own.length ? undefined : 'failed';
    for (const account of own) if (!(await collect.holdings(account)).ok) reason = 'failed';
    // 第一次看到的帳戶，整理過才讀得到。
    if (own.some((a) => !progressOf(a.alias))) { await db.call('rebuild', undefined); await readProgress(db); } else await readCurrent(db);
    return reason;
  };
  const stopped = (error: Stop): RefreshReason => (error.reason === 'limited' || error.reason === 'timeout' || error.reason === 'cancelled' ? error.reason : error.reason === 'marketDropped' ? 'dropped' : 'failed');
  const refreshBetween = async (collect: Collect, accounts: readonly Account[], db: AccountingDb) => {
    expireWanted();
    if (!wanted) return;
    wanted = undefined;
    refreshing = true;
    refreshToday().n++;
    changed();
    try { refreshed(await queryHoldings(collect, accounts, db)); } catch (error) {
      if (!(error instanceof Stop)) { refreshed('failed'); throw error; }
      refreshed(stopped(error));
      // 看盤斷了：這一次收集自己會停，要先查完補不回來的。
      if (error.reason === 'marketDropped') return;
      // 逾時、被限流：這一支不能再用了。收集晚一點再補，不算它失敗。
      throw error.reason === 'timeout' || error.reason === 'limited' ? new Stop('refresh') : error;
    }
  };
  const refreshAlone = async (signal: AbortSignal, say: (text: string) => void): Promise<RefreshReason | undefined> => {
    say('按「更新」查庫存');
    const { drops } = options.market();
    const dropped = () => options.market().drops > drops;
    const before = await links(signal);
    if (signal.aborted) return 'cancelled';
    if (!options.market().connected) return 'market';
    if (before === undefined || before >= MAX_CONNECTIONS) return 'connections';
    const today = refreshToday();
    today.n++;
    save();
    // 盤中登入：看盤一斷線就停，不等它登入完。
    const stop = new AbortController();
    const abort = () => stop.abort();
    signal.addEventListener('abort', abort, { once: true });
    const watch = setInterval(() => { if (dropped()) abort(); }, REFRESH_WATCH_MS);
    let db: AccountingDb | undefined;
    let session: AccountingSession | undefined;
    const [at, began, pauses] = [nowMs(), performance.now(), watchPauses()];
    let opening = false;
    const because = (reason: RefreshReason): RefreshReason => (dropped() ? 'dropped' : signal.aborted ? 'cancelled' : reason);
    try {
      db = live = await openDb();
      await readProgress(db);
      if (hidden()) return 'confirm';
      opening = true;
      const opened = await open(stop.signal, pauses.step);
      if (!opened.ok) return because('failed');
      pauses.step('query');
      session = opened.session;
      const list = await accountList(session);
      if (!list || list === 'limited') return because(list ?? 'failed');
      const matched = await matchAccounts(options.vault(), list.selectors, (progress ?? []).map((p) => p.account));
      if (!matched.ok) { if (matched.reason === 'otherAccounts') saved.other = true; return matched.reason === 'otherAccounts' ? 'confirm' : 'failed'; }
      const collect = collectFor(session, db, matched.accounts, list.people, stop.signal, { marketDropped: dropped, keep: () => false, stalled: new Set() });
      return await queryHoldings(collect, matched.accounts, db);
    } catch (error) {
      if (error instanceof Stop) return because(stopped(error));
      if (error instanceof AccountingDbError) cannotOpen(error.code);
      else log.warn('accounting.refresh-error', { name: error instanceof Error ? error.name : 'unknown' });
      return because('failed');
    } finally {
      clearInterval(watch);
      signal.removeEventListener('abort', abort);
      pauses.step('close');
      await session?.close();
      if (!(await removeLeft(shioajiDir, scratchDir))) log.warn('accounting.remove-failed');
      if (db) await readBooks(db);
      live = undefined;
      await db?.close();
      pauses.stop();
      // 還沒開就停下的不記：會蓋掉上一次真的量到的。
      if (opening) saved.pressed = { at, seconds: Math.round((performance.now() - began) / 1000), marketDrops: options.market().drops - drops, pauses: pauses.seen };
      if (dropped()) { today.drops++; saved.quietUntil = nowMs() + MARKET_DROPPED_MS; log.warn('accounting.market-dropped', { times: today.drops, refresh: true }); }
      save();
    }
  };
  const startRefresh = () => {
    wanted = undefined;
    refreshing = true;
    changed();
    // 中途丟錯的（例如設定存不進去）也算沒查成，不會一直寫「查詢中」。
    void start(async (signal, say) => { const reason = await refreshAlone(signal, say); refreshed(reason); }).finally(() => { if (refreshing) refreshed('failed'); });
  };
  /** 一件工作做完：還排著的自己開一支。 */
  const afterJob = () => {
    expireWanted();
    if (!wanted || closed) return;
    // 剛按過的 60 秒是這一次自己，不算。
    const blocked = refreshBlocked();
    if (blocked && blocked.reason !== 'recent') refreshed(blocked.reason); else startRefresh();
  };
  const holdings: HoldingsSource = {
    view() {
      if (!hasKey() && !current?.accounts.length) return undefined;
      expireWanted();
      const known = new Set(hidden() ? [] : mapped().map((k) => k.alias));
      return {
        accounts: (current?.accounts ?? []).filter((a) => known.has(a.account)), collecting: saved.on, ...(dbError === undefined ? {} : { problem: 'database' as const }),
        // 照登入時看到的帳戶：每天的收集沒打開時，期貨與複委託不會進資料庫，照樣要說合計裡沒有它們。
        notCovered: NOT_COVERED.filter(({ type }) => known.size && mapped().some((k) => k.type === type)).map(({ name }) => name),
        refresh: { state: refreshing ? 'running' : wanted ? 'queued' : 'idle', last: lastRefresh, blocked: refreshBlocked() },
      };
    },
    onChange(fn) { listeners.add(fn); },
    refresh() {
      if (closed || wanted || refreshing) return;
      if (refreshBlocked()) { changed(); return; }
      pressedAt = nowMs();
      if (job) { wanted = { at: pressedAt }; changed(); } else startRefresh();
    },
    cancel() { if (wanted) { wanted = undefined; pressedAt = undefined; changed(); } },
  };

  const collectDue = async (): Promise<void> => {
    // 庫存的畫面不管每天的收集開了沒都看得到以前的。
    if (!closed && !job && !progress && nowMs() >= dbRetryAt) await readDb();
    if (closed || !saved.on || !options.supported || job || !hasKey()) return;
    const now = nowMs();
    const slot = slotAt(now, tw, futures);
    if (!slot || droppedOut(slot) || now < quietUntil() || saved.limited === dayOf(now) || saved.other) return;
    if (waiting && now < waiting.until) return;
    if (!progress && now >= dbRetryAt) await readDb();
    if (!progress || job || closed || !saved.on || toConfirm().length) return;
    const plan = planOf(nowMs());
    waiting = undefined;
    if (!plan) return;
    if (options.gate.holder) { waitFor('probe', MINUTE, plan); return; }
    if (options.marketLimited()) { waitFor('marketLimited', CONNECTIONS_WAIT_MS, plan); return; }
    await start((signal, say) => run(plan, signal, say));
  };
  const tick = async (): Promise<void> => {
    await collectDue();
    // 收集過的已經順便讀了；沒有收集的、上次打不開的、拿到新的下市清單才另外打開。
    const list = progress?.length ? delisted() : undefined;
    if ((booksDue || dbError !== undefined || (list && list !== pastFrom)) && !closed && !reserved && !options.gate.holder && nowMs() >= Math.max(dbRetryAt, booksRetryAt ?? 0)) await readDb();
  };
  const safeTick = () => tick().catch((error: unknown) => { log.warn('accounting.collect-error', { name: error instanceof Error ? error.name : 'unknown' }); });

  const stopJob = async () => {
    if (!job) return;
    const { done, stop } = job;
    stop.abort();
    let late: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([done, new Promise<void>((resolve) => { late = setTimeout(resolve, CLOSE_MS); })]);
    clearTimeout(late);
  };

  // ---- 狀態 ----
  const accountStatus = (p: AccountProgress, now: number): AccountStatus => {
    const type = typeOf(p.account);
    const slot = slotAt(now, tw, futures);
    const kinds: DueKind[] = type === 'S' ? ['balance', 'settlements', 'positions'] : type === 'F' ? ['margin', 'positions'] : ['balance', 'settlements', 'positions'];
    const have = kinds.map((kind) => ({ kind, days: new Set(p.days[kind] ?? []) }));
    const days = type === 'F' ? futures : tw;
    // 從第一次查這個帳戶的那天起算，不管查不查得到：一天都沒存到的也看得到缺。期貨帳戶晚上才第一次看到的，從下一個交易日起。
    const firstMs = (p.firstFetchedAt ?? 0) / 1000;
    // 只按過「更新」的，還沒有哪一天該有。
    const firstDay = p.firstFetchedAt === undefined ? '9999-12-31' : type === 'F' && futures && firstMs >= at(dayOf(firstMs), '15:00') ? futures.next(dayOf(firstMs)) : dayOf(firstMs);
    const all = [...have.flatMap((h) => [...h.days]), ...p.unsettled.map((u) => u.day), firstDay].sort();
    // 晚上沒查到、隔天早上不再問的（複委託的餘額）也列：同一天的兩段一起看，後來查到了的不列。
    const lastDay = Object.keys(saved.tried).filter((id) => /\/(daily|late)$/.test(id)).sort().at(-1)?.slice(0, 10);
    const failedOf = (what: string) => (lastDay && saved.tried[`${lastDay}/${what}`]?.failed) || {};
    const savedSince = (kind: string) => (kind === 'realized' ? p.realized !== undefined && p.realized.next > lastDay! : have.some((h) => h.kind === kind && h.days.has((type === 'H' && us && usDay(at(lastDay!, DAILY_FROM), us)) || lastDay!)));
    const failing = Object.entries({ ...failedOf('daily'), ...failedOf('late') }).filter(([key]) => key.startsWith(`${p.account}/`)).map(([key, reason]) => ({ kind: key.slice(p.account.length + 1) as DueKind, reason })).filter((f) => f.reason === 'details' || !savedSince(f.kind));
    const missing: AccountStatus['missing'] = [];
    let missingDays = 0;
    if (type !== 'H' && days) {
      const pending = slot ? dueKinds(slot, type, p, now, us) : [];
      // 今天的還沒到時間就不算缺；正在補的那一天，還補得到的那幾種也不算。
      const last = type === 'F' ? (now >= at(dayOf(now), '15:00') ? dayOf(now) : days.previous(dayOf(now))) : now >= at(dayOf(now), DAILY_FROM) ? dayOf(now) : days.previous(dayOf(now));
      for (let day = days.isOpen(last) ? last : days.previous(last); day >= all[0]!; day = days.previous(day)) {
        const gone = have.filter((h) => !h.days.has(day) && !(slot?.day === day && pending.includes(h.kind)));
        if (!gone.length) continue;
        missingDays++;
        if (missing.length >= 20) continue;
        const tried = saved.tried[`${day}/${type === 'F' ? 'close' : 'daily'}`];
        const state = p.unsettled.find((u) => u.day === day)?.state;
        missing.push({ day, kinds: gone.map(({ kind }) => ({ kind, reason: (kind === 'positions' && state !== undefined ? state : undefined) ?? tried?.failed?.[`${p.account}/${kind}`] ?? (tried && tried.reason !== 'ok' ? tried.reason : 'notRun') })) });
      }
    }
    const r = p.realized;
    return {
      alias: p.account, type, lastAt: p.lastFetchedAt, kinds: have.map(({ kind, days: d }) => ({ kind, days: d.size, last: [...d].sort().at(-1) })), missing, missingDays, failing,
      realized: r && { from: r.from, through: new Date(Date.parse(`${r.next}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10), gap: r.next <= tw.previous(dayOf(now)) },
      backfill: !r ? 'none' : !backfillNext(r, options.backfillYears) ? 'done' : refusedOut(p.account) ? 'limit' : stuckBy(p.account) !== undefined ? 'stuck' : 'more', stuckBy: stuckBy(p.account), firstCloseYear: p.firstClose?.slice(0, 4),
      suspicious: p.recheck.length, missingLots: p.missingLots.length, unknownVenue: p.unknownVenue, unreadable: p.unreadable, checks: p.checks, clues: p.clues,
    };
  };
  const nextRun = (now: number): number | undefined => {
    if (!saved.on || !options.supported) return undefined;
    const slot = slotAt(now, tw, futures);
    if (slot && slot.kind !== 'close' && !droppedOut(slot)) {
      const next = anyOpen(slot, now) ? nextTry(slot, saved.tried[slot.id]) : undefined;
      if (next !== undefined) return Math.max(next, now, quietUntil());
    }
    const today = dayOf(now);
    const day = tw.isOpen(today) && now < at(today, DAILY_FROM) ? today : tw.next(today);
    return at(day, DAILY_FROM);
  };
  const backfillError = () => {
    const last = Object.keys(saved.tried).filter((id) => id.endsWith('/backfill')).sort().at(-1);
    const reason = last && saved.tried[last]!.reason;
    return reason && !['done', 'later', 'prices', 'ok', 'refresh'].includes(reason) ? reason : undefined;
  };
  const droppedOutAt = (now: number) => { const slot = slotAt(now, tw, futures); return slot !== undefined && droppedOut(slot); };
  const status = async (): Promise<CollectStatus> => {
    if (!progress && !job) await readDb();
    const now = nowMs();
    return {
      supported: options.supported, on: saved.on, hasKey: hasKey(), broken, running: job && { progress: job.progress, seconds: Math.round((performance.now() - job.startedAt) / 1000) },
      waiting: waiting && now < waiting.until ? waiting.reason : undefined, limited: saved.limited === dayOf(now), droppedOut: droppedOutAt(now),
      confirm: toConfirm(), other: saved.other === true, hold: saved.hold === true, prices, backfillError: backfillError(), changes: saved.changes, last: saved.last, pressed: saved.pressed, next: nextRun(now), dbError,
      file: existsSync(dbFile) ? { bytes: statSync(dbFile).size, sealed: isSealed(dbFile) } : undefined, backedUp: backedUp(), host: options.platform.accountingHost !== undefined, restored: saved.restored, asides: asides.filter((a) => a.fetches > 0 || a.marks > 0 || a.why),
      accounts: (progress ?? []).map((p) => accountStatus(p, now)),
      notYet: progress ? mapped().filter((k) => !progressOf(k.alias)).map(({ alias, type }) => ({ alias, type })) : [],
    };
  };

  // ---- 換電腦的確認（AC-2-8）----
  /** 不用再問、照舊的對照：確認過，而且這份資料庫裡有它。 */
  const keeps = (k: KnownAccount, asked: readonly string[]) => k.selector !== undefined && !asked.includes(k.alias) && progressOf(k.alias) !== undefined;
  const confirmStatus = async (): Promise<ConfirmStatus> => {
    if (!progress && !job) await readDb();
    if (pending && nowMs() - pending.at > CONFIRM_MS) pending = undefined;
    const known = knownAccounts(options.vault());
    const need = saved.other ? [...new Set([...known.filter((k) => k.selector).map((k) => k.alias), ...toConfirm()])].sort() : toConfirm();
    const tail = (s: Selector) => s.account_id.slice(-2);
    return {
      running: job !== undefined, progress: job?.progress, error: confirmError, listed: pending !== undefined, mapped: known.map((k) => ({ alias: k.alias, type: k.type, tail: k.selector && tail(k.selector) })),
      aliases: need.map((alias) => ({ alias, type: typeOf(alias) })),
      // 已經是別的代稱的帳戶不給選：一個帳戶只有一個代稱。
      choices: (pending?.selectors ?? []).map((s, i) => ({ n: i + 1, type: s.account_type, tail: tail(s) })).filter((_, i) => !known.some((k) => keeps(k, need) && sameAccount(k.selector!, pending!.selectors[i]!))),
    };
  };
  const login = async (signal: AbortSignal, say: (text: string) => void) => {
    let session: AccountingSession | undefined;
    try {
      const links4 = await links(signal);
      if (links4 !== undefined && links4 >= MAX_CONNECTIONS) { confirmError = 'connections'; return; }
      say('啟動帳務的 shioaji、登入');
      const opened = await open(signal);
      if (!opened.ok) { confirmError = opened.reason; return; }
      session = opened.session;
      const list = await accountList(session);
      if (list !== 'limited' && list?.selectors.length) pending = { at: nowMs(), selectors: list.selectors }; else confirmError = 'accounts';
    } finally {
      await session?.close();
      if (!(await removeLeft(shioajiDir, scratchDir))) log.warn('accounting.remove-failed');
    }
  };
  const accept = async (choose: unknown): Promise<void> => {
    // 和匯入排隊：對照是給匯入以前那一份的，寫到一半開始匯入的話，會蓋掉「要重新確認」。
    if (job || options.gate.holder) throw new AdminError('正在查帳務或匯入：等它跑完再確認');
    options.gate.holder = 'confirm';
    try { await acceptNow(choose); } finally { options.gate.holder = undefined; }
  };
  const acceptNow = async (choose: unknown): Promise<void> => {
    const { aliases, choices } = await confirmStatus();
    if (!progress) throw new AdminError('帳務資料庫打不開，或正在用：等一下再試');
    if (!pending) throw new AdminError('帳戶清單過期了：再跑一次 accounting-confirm');
    const picks = typeof choose === 'object' && choose !== null ? choose as Record<string, unknown> : {};
    const used = new Set<number>();
    const result = aliases.map(({ alias, type }) => {
      const n = picks[alias];
      if (n === 0) return { alias, selector: undefined };
      const choice = choices.find((c) => c.n === n);
      if (!choice || choice.type !== type || used.has(choice.n)) throw new AdminError('選的帳戶不對：種類要一樣，一個帳戶只能選一次');
      used.add(choice.n);
      return { alias, selector: pending!.selectors[choice.n - 1] };
    });
    // 這份資料庫裡沒有的代稱清掉：那個帳戶下次登入時重新給。資料庫裡有、沒在問的照舊。最後才記是哪一份資料庫：中間斷了就再確認一次。
    const asked = aliases.map((a) => a.alias);
    const gone = knownAccounts(options.vault()).filter((k) => k.selector && !asked.includes(k.alias) && !keeps(k, asked));
    for (const { alias, selector } of [...gone.map(({ alias }) => ({ alias, selector: undefined })), ...result]) await saveAccount(options.vault(), alias, selector);
    if (first !== undefined) await options.vault().set(DATABASE_NAME, first);
    pending = undefined;
    delete saved.other;
    save();
    // 以前讀的是照舊的對照，不能再拿出來。
    noBooks();
    booksDue = true;
    changed();
  };

  const need = (what: string) => {
    if (closed) throw new AdminError('伺服器正在停');
    if (!options.supported) throw new AdminError(`這個平台還不能${what}：帳務那支 shioaji 的下單鎖還沒在這個平台驗過`);
    if (!hasKey()) throw new AdminError('保管處裡沒有帳務的金鑰：照安裝說明〈帳務專用的金鑰〉先存');
  };

  /** 匯出、匯入：和收集、探針排隊，資料庫一次只有一個在用。 */
  const notBusy = (): void => { if (job || options.gate.holder) throw new AdminError('正在查帳務：等它跑完再試（accounting-status 看得到）'); };
  const withDb = async <T>(what: string, fn: (db: AccountingDb) => Promise<T>): Promise<T> => {
    if (closed) throw new AdminError('伺服器正在停');
    notBusy();
    let result: { ok: true; value: T } | { ok: false; error: unknown } = { ok: false, error: undefined };
    await start(async (_signal, say) => {
      say(what);
      let db: AccountingDb | undefined;
      try {
        db = await openDb();
        result = { ok: true, value: await fn(db) };
      } catch (error) { result = { ok: false, error }; } finally { await db?.close(); }
    });
    const got = result as { ok: true; value: T } | { ok: false; error: unknown };
    if (!got.ok) throw got.error;
    return got.value;
  };
  const hasBooks = () => existsSync(dbFile) || existsSync(lastGoodOf(dbFile));
  const write = async (edit: UserEdit): Promise<DbCalls['edit']['result']> => {
    const writeTo = async (db: AccountingDb, shared = false) => {
      const accounts = mapped().filter((k) => k.type === 'S').map((k) => k.alias);
      const done = await db.call('edit', { edit, accounts, at: Math.round(nowMs() * 1000) });
      if (done === 'ok') await readBooks(db, shared);
      return done;
    };
    for (let reads = 0; ; ) {
      if (closed) throw new AdminError('伺服器正在停');
      if (hidden()) throw new AdminError('還不知道帳務是哪個帳戶的');
      const db = live;
      if (db) try {
        const done = await writeTo(db, true);
        // 真的讀不出來的（不是剛好在關檔），畫面已經說了打不開，不用再等。
        if (done !== 'ok' || !booksDue || booksRetryAt !== undefined || ++reads > WRITE_READS) return done;
      } catch (error) { if (live === db) throw error; }
      // 寫到一半剛好關掉了、寫好了但還讀不到新的：等一下換一份再做一次，寫過的再寫一次不會多一筆。
      if (db || job || options.gate.holder || reserved || reading) { await new Promise((resolve) => { setTimeout(resolve, WRITE_WAIT_MS); }); continue; }
      // 剛好刪掉了：不要因為存設定又生出一份空的。
      if (!hasBooks()) throw new AdminError('沒有帳務');
      return withDb('存交易分析的設定', writeTo);
    }
  };
  const transfer = createTransfer({
    dataDir: options.dataDir, dir, dbFile, platform: options.platform, vault: options.vault, log, nowMs, withDb, reserve,
    asides: () => asides.filter((a) => !a.why).map((a) => a.file), sealedOnly: options.platform.accountingHost !== undefined,
    imported: async (db) => { pending = undefined; await fillPast(db); await readProgress(db); await readBooks(db); asides = await db.call('aside', undefined); return toConfirm(); },
  });

  return {
    tick,
    halt: stopJob,
    holdings,
    books: {
      view: () => ((!hasKey() && !books) || hidden() ? undefined : { books, ...(dbError === undefined && booksRetryAt === undefined ? {} : { problem: 'database' as const }) }),
      onChange(fn) { listeners.add(fn); },
      async read() {
        // 正在用時不能自己打開：加密的檔放在記憶體，兩份都存會互相蓋掉。
        const fresh = !progress || dbError !== undefined;
        if (fresh) { notBusy(); await readDb(); }
        if (dbError !== undefined) throw new AdminError(`帳務資料庫打不開（${dbError}）：看 accounting-status`);
        if (hidden()) throw new AdminError('還不知道帳務是哪個帳戶的：先跑 accounting-confirm');
        if (!fresh && hasBooks()) await withDb('給交易分析讀帳務', readBooks);
        if (booksDue) throw new AdminError('帳務資料庫讀不出來：看 accounting-status');
      },
      write,
    },
    begin() { beganAt ??= nowMs(); timer ??= setInterval(() => { void safeTick(); }, options.tickMs ?? TICK_MS); timer.unref?.(); void safeTick(); },
    async close() { closed = true; clearInterval(timer); await stopJob(); await reading; },
    commands: {
      ...transfer,
      'accounting-auto': async (args) => {
        if (typeof args.on !== 'boolean') throw new AdminError('要寫 on 或 off');
        if (args.on) need('收集帳務');
        saved.on = args.on;
        save();
        log.info('accounting.auto', { on: args.on });
        // 關掉：正在查的停下、登出、它的檔刪掉，這裡等到做完。
        if (!args.on) await stopJob(); else void safeTick();
        return status();
      },
      'accounting-status': status,
      'accounting-backfill': async () => {
        need('收集帳務');
        if (!saved.on) throw new AdminError('每天的收集還沒打開：先跑 accounting-auto on');
        saved.checked = true;
        saved.refused = {};
        saved.stuck = {};
        delete saved.hold;
        for (const id of Object.keys(saved.tried)) if (id.endsWith('/backfill')) delete saved.tried[id];
        save();
        void safeTick();
        return status();
      },
      'accounting-confirm': async (args) => {
        if (args.action === 'accept') { await accept(args.choose); void safeTick(); return confirmStatus(); }
        const now = await confirmStatus();
        if (args.action === 'start' && now.aliases.length && !pending) {
          need('確認帳戶');
          if (job || options.gate.holder) throw new AdminError('帳務的 shioaji 正在用：等它跑完再試');
          confirmError = undefined;
          void start(login);
        }
        return confirmStatus();
      },
      'accounting-delete': async (args) => {
        if (args.sure !== true) throw new AdminError('要再輸入一次確認');
        if (options.gate.holder === 'probe') throw new AdminError('accounting-probe 還在跑：等它跑完');
        if (options.gate.holder === 'confirm') throw new AdminError('正在存帳戶的對照：等一下再試');
        // 從停下收集到鑰匙清掉，都不能插進「更新」：會留下剛查到的庫存，鑰匙卻沒了。
        return reserve(async () => {
          if (saved.on) { saved.on = false; save(); }
          await stopJob();
          await reading;
          if (job) throw new AdminError('收集還沒停下來：等一下再試');
          options.gate.holder = 'delete';
          try {
            try { await cleanupAccounting(shioajiDir, log, options.session?.platform); } catch { log.warn('accounting.cleanup-failed'); }
            let removed = true;
            for (const path of [dir, shioajiDir, join(options.dataDir, TRANSFER_FOLDER), ...(scratchDir ? [scratchDir] : [])]) {
              try { await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { removed = false; }
              if (existsSync(path)) removed = false;
            }
            saved = fresh();
            broken = false;
            progress = undefined;
            current = undefined;
            noBooks();
            lastRefresh = null;
            changed();
            first = prices = undefined;
            dbError = undefined;
            dbRetryAt = 0;
            pending = undefined;
            for (const { alias, selector } of knownAccounts(options.vault())) if (selector) await saveAccount(options.vault(), alias, undefined);
            if (options.vault().get(DATABASE_NAME)) await options.vault().set(DATABASE_NAME, '-');
            await dropFileKey(options.vault());
            log.info('accounting.deleted', { removed });
            return { removed };
          } finally { options.gate.holder = undefined; }
        });
      },
    },
  };
}
