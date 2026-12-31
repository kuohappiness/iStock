// 每天把除權息公告的原文存下來（docs/tasks/trade-analysis.md 第 1 段）。
// 上市、上櫃公司的現金股利發放日只寫在每日重大訊息裡，來源只給前一天的：那一天沒收到就補不回來。
// - 伺服器開著時每 💡 1 分鐘看一次，每張表 💡 3 小時抓一次；沒抓成、或拿到空的表，💡 1 小時後再試。
//   盤中（💡 08:30～13:45）只有前一個交易日的還沒收到才抓：讀一大張表會佔主執行緒一下。
// - 一次抓整張表，和使用者持有什麼無關；log 與狀態只有筆數與日期，沒有代號。
// - 一張表失敗不影響另一張，也不影響行情。
// - 進度和公告放同一個檔（market.sqlite），刪掉時一起不見、從頭抓。
// - 每股股利、換發率與報酬指數的表在 share-tables.ts，從這裡一起開、一起關。
// 管理指令：dividend-sync 現在就抓一次；dividend-status 看上次的結果、收過哪幾天、漏了哪幾天，與每一張表補到哪裡。
import { BlockedError, FormatError, NetworkError, noticeDates, NOTICE_FEEDS, parseNotices } from '@istock/adapter-twse-tpex';
import type { NoticeFeed, SiteClient } from '@istock/adapter-twse-tpex';
import { addDays, localParts } from '@istock/sdk';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';
import { shareTables } from './share-tables.ts';
import type { ShareTablesStatus } from './share-tables.ts';
import { createAsk, MARKET_HOURS } from './site-ask.ts';

export interface DividendOptions {
  /** 和 exchange.ts 同一個：同一台主機不會同時有兩個請求。 */
  client: SiteClient;
  /** 是不是交易日；不知道的是 undefined，照交易日算。 */
  isTradingDay: (day: string) => boolean | undefined;
  /** 官方日 K 正在補：股利的表等它。 */
  busy?: () => Promise<boolean>;
  /** 官方日 K 上次補完的時間（微秒）；沒給就不等它。 */
  dailyAt?: () => Promise<number>;
  /** 微秒。 */
  systemNow?: () => number;
  /** 一個請求最多等多久（毫秒，含排隊）。 */
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

interface FeedStatus {
  lastTryAt: number;
  lastOkAt?: number;
  result: 'ok' | 'empty' | 'format' | 'blocked' | 'network' | 'failed';
  /** 收過的最後一天。 */
  through?: string;
  /** 上一次抓成功的：整張表幾則、和股利有關幾則、寫得出發放日幾則、新存幾則、日期或代號看不懂幾則。 */
  counts?: { rows: number; kept: number; payDays: number; added: number; skipped: number };
}
type Status = Record<string, FeedStatus>;

export interface DividendStatus {
  running: boolean;
  total: number;
  tables: ShareTablesStatus;
  feeds: (Partial<FeedStatus> & { venue: string; from: string | null; to: string | null; days: number; missing: string[] })[];
}

const STATUS_META = 'dividend.notices';
const HOUR = 3_600_000_000;
const AGAIN = 3 * HOUR;
const RETRY = HOUR;
/** 連不上（櫃買偶爾回 525）很快就再試：伺服器不一定一直開著。 */
const RETRY_NETWORK = HOUR / 6;
const CHECK_MS = 60_000;
/** 這個時刻之後，來源應該已經換成昨天的（2026-12-30 看到證交所 05:24 換；💡 留一點餘裕）。 */
const RENEWED = 7 * HOUR;

export function dividendCommands(host: CommandHost, options: DividendOptions): Record<string, AdminCommand> {
  const now = options.systemNow ?? (() => Date.now() * 1000);
  const stop = new AbortController();
  const ask = createAsk(options.client, stop.signal, options.timeoutMs);
  let current: Promise<void> | undefined;
  /** 讀過一次就留在記憶體：存不進資料庫時也不會每分鐘重抓。 */
  let status: Status | undefined;
  const tables = shareTables(host, { ask, stop: stop.signal, now, isTradingDay: options.isTradingDay, busy: options.busy ?? (async () => false), dailyAt: options.dailyAt ?? (async () => Infinity) });
  const timer = (options.setTimer ?? ((fn, ms) => setInterval(fn, ms)))(() => { tick().catch(() => undefined); tables.tick().catch(() => undefined); }, CHECK_MS);
  host.onStop(async () => {
    stop.abort(new Error('伺服器要關了'));
    (options.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(timer);
    await Promise.all([current, tables.idle()]);
  });

  const load = async (): Promise<Status> => {
    if (status) return status;
    let saved: unknown;
    try { saved = JSON.parse((await host.storage.getMarketMeta(STATUS_META)) ?? '{}'); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    return (status ??= typeof saved === 'object' && saved !== null ? saved as Status : {});
  };

  /** 來源現在應該有的最後一個交易日。 */
  const expected = (): string => {
    const { day, microsOfDay } = localParts(now(), 'TWSE');
    let last = addDays(day, microsOfDay >= RENEWED ? -1 : -2);
    for (let i = 0; i < 30 && options.isTradingDay(last) === false; i++) last = addDays(last, -1);
    return last;
  };

  const due = (feed: FeedStatus | undefined): boolean => {
    // 時鐘往回調過（上次抓的時間在未來）：當成還沒抓過。
    if (!feed || feed.lastTryAt > now()) return true;
    if (now() - feed.lastTryAt < (feed.result === 'ok' ? AGAIN : feed.result === 'network' ? RETRY_NETWORK : RETRY)) return false;
    const { microsOfDay } = localParts(now(), 'TWSE');
    const trading = microsOfDay >= MARKET_HOURS[0] && microsOfDay < MARKET_HOURS[1];
    return !trading || (feed.through ?? '') < expected();
  };

  const collect = async (feed: NoticeFeed, last: FeedStatus | undefined): Promise<FeedStatus | undefined> => {
    const at = now();
    try {
      const parsed = parseNotices(feed, await ask(feed.site, { url: feed.url }));
      if (!parsed.rows) {
        host.log.info('dividend.notices-empty', { feed: feed.id });
        return { ...last, lastTryAt: at, result: 'empty' };
      }
      // 日期寫到未來的：公告照存，但不算收過那一天（不然會一直以為最新的已經有了）。
      const today = localParts(at, 'TWSE').day;
      const days = parsed.days.filter((day) => day <= today);
      const added = await host.storage.saveNotices(feed.venue, parsed.notices, days);
      const counts = { rows: parsed.rows, kept: parsed.notices.length, payDays: parsed.notices.filter((n) => noticeDates(n).payDay).length, added, skipped: parsed.skipped };
      host.log.info('dividend.notices', { feed: feed.id, ...counts });
      return { lastTryAt: at, lastOkAt: at, result: 'ok', through: [last?.through ?? '', days.at(-1) ?? ''].sort().at(-1)!, counts };
    } catch (error) {
      if (stop.signal.aborted) return last;
      const result = error instanceof FormatError ? 'format' : error instanceof BlockedError ? 'blocked' : error instanceof NetworkError ? 'network' : 'failed';
      host.log.warn('dividend.notices-failed', { feed: feed.id, result, kind: error instanceof Error ? error.name : 'unknown' });
      return { ...last, lastTryAt: at, result };
    }
  };

  /** 開始抓這幾張表；已經在抓、或要關機就不開始。 */
  const start = (feeds: readonly NoticeFeed[], known: Status): boolean => {
    if (current || stop.signal.aborted) return false;
    current = Promise.all(feeds.map(async (feed) => { const next = await collect(feed, known[feed.id]); if (next) known[feed.id] = next; }))
      .then(() => host.storage.setMarketMeta(STATUS_META, JSON.stringify(known)))
      .catch((error: unknown) => host.log.warn('dividend.status-save-failed', { kind: error instanceof Error ? error.name : 'unknown' }))
      .finally(() => { current = undefined; });
    return true;
  };

  const tick = async () => {
    const known = await load();
    const feeds = NOTICE_FEEDS.filter((feed) => due(known[feed.id]));
    if (feeds.length) start(feeds, known);
  };

  /** 從收過的第一天到來源現在應該有的那一天，沒收到的交易日。 */
  const missing = (days: readonly string[]): string[] => {
    const have = new Set(days);
    const end = expected();
    const out: string[] = [];
    for (let day = days[0]; day !== undefined && day <= end; day = addDays(day, 1)) if (!have.has(day) && options.isTradingDay(day) !== false) out.push(day);
    return out;
  };

  return {
    'dividend-sync': async () => {
      const known = await load();
      tables.start();
      return { result: start(NOTICE_FEEDS, known) ? 'started' : stop.signal.aborted ? 'stopping' : 'busy' };
    },
    'dividend-status': async (): Promise<DividendStatus> => {
      const [known, summary] = await Promise.all([load(), host.storage.noticeSummary()]);
      const shares = await tables.status();
      return {
        running: current !== undefined, total: summary.total, tables: shares,
        feeds: NOTICE_FEEDS.map((feed) => {
          const days = summary.days[feed.venue] ?? [];
          return { ...known[feed.id], venue: feed.venue, from: days[0] ?? null, to: days.at(-1) ?? null, days: days.length, missing: missing(days) };
        }),
      };
    },
  };
}
