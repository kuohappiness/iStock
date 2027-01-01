// 每股股利、換發率與報酬指數（docs/tasks/trade-analysis.md 3.4、3.5）：每天更新、往回補到每張表最早的那天。
// - 每天 💡 18:00 以後，每一張表重抓最近 💡 90 天與還沒除息的預告，內容變了才多存一筆；停機幾天，從上次成功的那天往前 90 天補起。
//   忽然少一大半的先不收，隔兩天還是一樣才算數。
// - 之後往回補，一次一年；報酬指數補完，再問明細頁（同一天有除權的、減資的），一次一檔、新的在前，表上有的全部都問。
//   明細先問近 💡 三年的，再問更早的。做到一半停掉，下一次從那裡接著做。某一年讀不懂的記下來、先補更早的，一週後再試那一段。
//   往回補的問得多，等當天的官方日 K 補完才做（它一直沒成功時，等到半夜）：被擋時整個網站一起停，不能拖到它。
// - 以前存的現金增資沒有認購價與認購率，最後才重問那幾筆；要問哪些只看存著的公開資料。
// - 網站一律問整張表，這裡讀不到帳務；log 與狀態只有筆數與日期，沒有代號。
// - 盤中與官方日 K 正在補的時候不做；一張表失敗不影響別的表。被擋的那個網站這一次就停，之後再試。
// - 進度和資料放同一個檔（market.sqlite），刪掉時一起不見、從頭抓。
import { BlockedError, ETF_PAYOUTS, FORECAST_TABLES, FormatError, NetworkError, SHARE_TABLES, TOTAL_RETURN } from '@istock/adapter-twse-tpex';
import type { ShareBody, ShareTable } from '@istock/adapter-twse-tpex';
import { addDays, localParts, localToMicros } from '@istock/sdk';
import type { CommandHost } from '../server.ts';
import { MARKET_HOURS } from './site-ask.ts';
import type { Ask } from './site-ask.ts';

interface Options {
  ask: Ask;
  stop: AbortSignal;
  /** 微秒。 */
  now: () => number;
  isTradingDay: (day: string) => boolean | undefined;
  /** 官方日 K 正在補。 */
  busy: () => Promise<boolean>;
  /** 官方日 K 上次補完的時間（微秒）。 */
  dailyAt: () => Promise<number>;
}

/** late：來源還沒放最近一個交易日的，過一小時再問。 */
type Result = 'ok' | 'late' | 'empty' | 'shrunk' | 'format' | 'blocked' | 'network' | 'failed';
export interface TableStatus {
  lastTryAt: number;
  result: Result;
  lastOkAt?: number;
  /** 抓到哪一天；結果的表另外有從哪一天起都抓過（往回補到哪裡）。 */
  through?: string;
  from?: string;
  /** 往回補時讀不懂、先跳過的那幾段。 */
  gaps?: Gap[];
  /** 從哪天起一直「少太多」。 */
  shrunkSince?: string;
  /** ETF 的配息與公告存在一起，數不出來：記最近一次看到幾筆。 */
  rows?: number;
}
interface Gap { from: string; to: string; at: number }
type Status = Record<string, TableStatus>;
export interface ShareTablesStatus {
  running: boolean;
  tables: (Partial<TableStatus> & { id: string; rows: number; revisions: number; /** 還沒問、或還沒有答案的明細。 */ details?: number; complete?: boolean; /** 往回補這一次的結果。 */ past?: Result; /** 上次問明細的結果。 */ asked?: Result; /** 有現金增資的幾筆、認購價與認購率都有的幾筆、還沒重問的幾筆。 */ rights?: { rows: number; priced: number; left: number } })[];
  totalReturn: Partial<TableStatus> & { days: number; missing: string[]; complete: boolean };
}

/** 計算要看的：每個市場的股利結果抓到哪一天。 */
export const SHARES_META = 'dividend.tables';
export const TOTAL_RETURN_INDEX = 'TWSE:TAIEX-TR';

const DAY = 86_400_000_000;
const HOUR = 3_600_000_000;
const PUBLISHED_HOUR = 18;
const AGAIN_DAYS = 90;
const YEAR_DAYS = 365;
const RETRY = HOUR;
const RETRY_NETWORK = HOUR / 6;
/** 明細沒有答案的，多久再問一次。 */
const DETAIL_AGAIN = 7 * DAY;
/** 沒補到認購價的，多久再問一次。 */
const RIGHTS_AGAIN = 7 * DAY;
/** 往回補讀不懂的那一段，多久再試一次。 */
const GAP_AGAIN = 7 * DAY;
/** 💡 隔這麼多天還是少那麼多：當成真的。 */
const SHRUNK_DAYS = 2;
/** 💡 等官方日 K 最久等多久。 */
const DAILY_WAIT = 6 * HOUR;
/** 💡 明細先問這麼近的。 */
const RECENT_DAYS = 3 * YEAR_DAYS;
const PAST = '.past';
/** 這麼長的一段裡，除權息不會一筆都沒有。 */
const LONG_DAYS = 180;
/** 明細連著幾次看不懂就停：多半是網站改版。 */
const DETAIL_BROKEN = 3;
const FOREVER = '9999-12-31';
/** 多久看一次有沒有要做的。 */
const LOOK = HOUR / 6;

const monthOf = (day: string) => day.slice(0, 7);
const nextMonth = (month: string) => monthOf(addDays(`${month}-28`, 4));
const lastMonth = (month: string) => monthOf(addDays(`${month}-01`, -1));

export const isBackfilled = (t: TableStatus | undefined, earliest: string) => t?.from !== undefined && t.from <= earliest;
/** 這張表還沒抓到的日子（含頭尾）：落在裡面的，沒看到股利不等於沒有。 */
export function unknownDays(status: Readonly<Status>, table: Pick<ShareTable, 'id' | 'earliest'>): { from: string; to: string }[] {
  const t = status[table.id];
  if (!t?.from || !t.through) return [{ from: '0001-01-01', to: FOREVER }];
  return [{ from: '0001-01-01', to: addDays(isBackfilled(t, table.earliest) ? table.earliest : t.from, -1) }, ...(t.gaps ?? []).map(({ from, to }) => ({ from, to })), { from: addDays(t.through, 1), to: FOREVER }];
}

/** 結果裡有認購價與認購率的：兩個市場的除權息。 */
const hasRights = (table: ShareTable) => table.id.endsWith('.dividend');
const rightsIn = (table: ShareTable) => (table.detail ? `${table.id}.detail` : table.id);

/** 這一次先不做了（盤中、官方日 K 開始補、要關機）。 */
class Pause extends Error {}

export function shareTables(host: CommandHost, options: Options) {
  const { ask, stop, now } = options;
  let current: Promise<void> | undefined;
  let known: Status | undefined;
  let looked: number | undefined;

  const load = async (): Promise<Status> => {
    if (known) return known;
    let saved: unknown;
    try { saved = JSON.parse((await host.storage.getMarketMeta(SHARES_META)) ?? '{}'); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    return (known ??= typeof saved === 'object' && saved !== null ? saved as Status : {});
  };
  const save = async (status: Status) => { await host.storage.setMarketMeta(SHARES_META, JSON.stringify(status)); };

  const today = () => localParts(now(), 'TWSE').day;
  /** 最近一個已過的 18:00。 */
  const published = (): number => {
    const at = localToMicros('TWSE', today(), PUBLISHED_HOUR);
    return now() >= at ? at : at - DAY;
  };
  /** 應該已經公布的最近一個交易日。 */
  const newest = (): string | undefined => {
    let day = localParts(published(), 'TWSE').day;
    for (let i = 0; i < 15; i++, day = addDays(day, -1)) if (options.isTradingDay(day) === true) return day;
    return undefined;
  };
  const trading = () => { const { day, microsOfDay } = localParts(now(), 'TWSE'); return microsOfDay >= MARKET_HOURS[0] && microsOfDay < MARKET_HOURS[1] && options.isTradingDay(day) !== false; };
  /** 官方日 K 還沒補完，先不往回補。 */
  const early = async () => {
    const { day, microsOfDay } = localParts(now(), 'TWSE'); return microsOfDay >= MARKET_HOURS[0] && microsOfDay < PUBLISHED_HOUR * HOUR && options.isTradingDay(day) !== false
      || now() - published() < DAILY_WAIT && (await options.dailyAt()) < published();
  };
  const paused = async () => stop.aborted || trading() || (await options.busy());
  const request: Ask = async (site, what) => { if (await paused()) throw new Pause(); return ask(site, what); };

  /** 現在該不該抓：成功過的等下一個 18:00，失敗的隔一陣子。 */
  const due = (t: TableStatus | undefined): boolean => {
    if (!t || t.lastTryAt > now()) return true;
    if (t.result === 'ok') return (t.lastOkAt ?? 0) < published() || t.lastOkAt! > now();
    return now() - t.lastTryAt >= (t.result === 'network' ? RETRY_NETWORK : RETRY);
  };
  const retryLater = (t: TableStatus | undefined) => t !== undefined && t.result !== 'ok' && !due(t);

  /** 做一張表的一件事，把結果記下來。回這個網站還能不能繼續問。 */
  const attempt = async (status: Status, id: string, work: () => Promise<Partial<TableStatus> | Exclude<Result, 'ok'>>): Promise<boolean> => {
    const at = now();
    let result: Result;
    try {
      const r = await work();
      if (typeof r === 'object') {
        const { shrunkSince: _, ...old } = status[id] ?? {};
        status[id] = { ...old, ...r, lastTryAt: at, result: 'ok' };
        await save(status);
        return true;
      }
      result = r;
    } catch (error) {
      if (error instanceof Pause || stop.aborted) throw new Pause();
      result = error instanceof FormatError ? 'format' : error instanceof BlockedError ? 'blocked' : error instanceof NetworkError ? 'network' : 'failed';
      host.log.warn('dividend.table-failed', { table: id, result, kind: error instanceof Error ? error.name : 'unknown' });
    }
    status[id] = { ...status[id], lastTryAt: at, result, ...(result === 'shrunk' && !status[id]?.shrunkSince ? { shrunkSince: today() } : {}) };
    await save(status);
    return result !== 'blocked' && result !== 'network';
  };

  const isSure = (t: TableStatus | undefined) => t?.result === 'shrunk' && t.shrunkSince !== undefined && addDays(t.shrunkSince, SHRUNK_DAYS) <= today();
  const store = async (table: ShareTable, from: string, to: string, sure = false): Promise<'ok' | 'shrunk' | 'empty'> => {
    const rows = table.parse(await request(table.venue, table.request(from, to)));
    if (!rows.length && table.id.endsWith('.dividend') && addDays(from, LONG_DAYS) <= to) return 'empty';
    const saved = await host.storage.saveShares(table.id, table.venue, rows, { from, to }, sure);
    if (!saved.ok) return saved.refused;
    if (saved.added || saved.changed || saved.gone) host.log.info('dividend.table', { table: table.id, rows: rows.length, added: saved.added, changed: saved.changed, gone: saved.gone });
    return 'ok';
  };
  /** 最近的。 */
  const refresh = (table: ShareTable, old: TableStatus | undefined) => async () => {
    const at = now();
    const to = today();
    // 時鐘走快過的話，上次的日子可能比今天晚。
    const seen = old?.through !== undefined && old.through < to ? old.through : to;
    const start = [addDays(seen, -AGAIN_DAYS), addDays(to, -YEAR_DAYS)].sort().at(-1)!;
    const result = await store(table, start, to, isSure(old));
    if (result !== 'ok') return result;
    // 當天的 18:00 以後才算看過當天。停太久、和以前抓過的接不起來時，從這裡重新往回補。
    const joined = old?.from !== undefined && old.through !== undefined && addDays(seen, 1) >= start;
    return { lastOkAt: at, through: at >= localToMicros('TWSE', to, PUBLISHED_HOUR) ? to : addDays(to, -1), from: joined && old.from! < start ? old.from! : start };
  };
  /** 往回補一段；讀不懂的記下來，不擋更早的。一週後再試還是少那麼多，就當成真的。 */
  const fill = (status: Status, table: ShareTable, from: string, to: string) => async () => {
    let result: Result = 'format';
    const again = status[table.id]!.gaps?.some((g) => g.from === from) ?? false;
    try { result = await store(table, from, to, again); } catch (error) { if (!(error instanceof FormatError)) throw error; }
    const t = status[table.id]!;
    const gaps = (t.gaps ?? []).filter((g) => g.from !== from);
    if (result !== 'ok') gaps.push({ from, to, at: now() });
    status[table.id] = { ...t, from: t.from! < from ? t.from! : from, gaps };
    return result === 'ok' ? {} : result;
  };
  /** 沒補完的一段一段補；回這個網站還能不能繼續問。 */
  const past = async (status: Status, table: ShareTable): Promise<boolean> => {
    const id = table.id + PAST;
    const next = (): { from: string; to: string } | undefined => {
      const t = status[table.id];
      if (!t?.from) return undefined;
      if (!isBackfilled(t, table.earliest)) return { from: [addDays(t.from, -YEAR_DAYS), table.earliest].sort().at(-1)!, to: addDays(t.from, -1) };
      return t.gaps?.find((g) => now() - g.at >= GAP_AGAIN || g.at > now());
    };
    for (let at = next(); at; at = next()) {
      const last = status[id];
      if (last && (last.result === 'blocked' || last.result === 'network' || last.result === 'failed') && !due(last)) return last.result === 'failed';
      if (!(await attempt(status, id, fill(status, table, at.from, at.to)))) return false;
      if (status[id]!.result === 'failed') return true;
    }
    return true;
  };

  /** since：只問這天以後的，還不算問完。 */
  const details = async (status: Status, table: ShareTable, since?: string): Promise<boolean> => {
    const id = `${table.id}.detail`;
    // 表都抓完才輪到這裡，之後一天看一次就好。
    if (!table.detail || !due(status[id])) return true;
    return attempt(status, id, async () => {
      const pending = (await host.storage.pendingShareDetails(table.id, now() - DETAIL_AGAIN)).filter((p) => p.day >= (since ?? ''));
      let broken = 0;
      for (const { code, day, key } of pending) {
        let body;
        try {
          body = table.detail!.parse(await request(table.venue, table.detail!.request(key)));
          broken = 0;
        } catch (error) {
          if (!(error instanceof FormatError) || ++broken >= DETAIL_BROKEN) throw error;
        }
        await host.storage.saveShares(id, table.venue, [{ code, day, body }]);
      }
      if (pending.length) host.log.info('dividend.details', { table: table.id, asked: pending.length });
      return since === undefined ? { lastOkAt: now() } : {};
    });
  };

  /**
   * 以前存的現金增資，補上認購價與認購率；狀態另外記：不算「明細問過了」，不會因此重算。
   * 只補這兩格，原本存著的別的數字不動：90 天以前的平常不重讀，不能因為這裡而改變。
   * 讀不懂、沒有答案、找不到欄位的，一週後再問。連著讀不懂就停在那裡，一週後從下一筆接著問。
   */
  const rights = async (status: Status, table: ShareTable): Promise<boolean> => {
    const id = `${table.id}.rights`;
    const last = status[id];
    if (!hasRights(table) || !(last?.result === 'ok' ? now() - last.lastOkAt! >= RIGHTS_AGAIN || last.lastOkAt! > now() : due(last))) return true;
    return attempt(status, id, async () => {
      const source = rightsIn(table);
      const all = await host.storage.pendingShareRights(source);
      const rest = all.filter((p) => p.day < (last?.from ?? FOREVER));
      let pending = rest.length ? rest : all;
      let [asked, broken] = [0, 0];
      while (pending.length) {
        const { code, day, key } = pending[0]!;
        // 明細一次一檔；結果表一次一年。
        const from = addDays(day, 1 - YEAR_DAYS);
        const batch = table.detail ? pending.slice(0, 1) : pending.filter((p) => p.day >= from);
        pending = pending.slice(batch.length);
        asked++;
        let found: { code: string; day: string; body: ShareBody | undefined }[];
        try {
          found = table.detail ? [{ code, day, body: table.detail.parse(await request(table.venue, table.detail.request(key))) }] : table.parse(await request(table.venue, table.request(from, day)));
          broken = 0;
        } catch (error) {
          if (!(error instanceof FormatError)) throw error;
          if (++broken < DETAIL_BROKEN) continue;
          host.log.warn('dividend.rights-stopped', { table: table.id, asked });
          return { lastOkAt: now(), from: day };
        }
        const rows = batch.flatMap((p) => {
          const same = found.filter((f) => f.code === p.code && f.day === p.day && f.body?.rights).map((f) => f.body!);
          // 寫了兩次又不一樣的：分不出哪個對。
          const one = (name: 'rightsPrice' | 'rightsRatio') => (same.every((b) => b[name] === same[0]![name]) ? same[0]?.[name] : null);
          const [rightsPrice, rightsRatio] = [one('rightsPrice'), one('rightsRatio')];
          return rightsPrice !== undefined && rightsRatio !== undefined ? [{ code: p.code, day: p.day, body: { ...p.body, rightsPrice, rightsRatio } }] : [];
        });
        if (rows.length) await host.storage.saveShares(source, table.venue, rows);
        // 中途停掉時，下一次從這裡接著問：前面沒有答案的不擋住後面的。
        if (pending[0]?.day !== day) status[id] = { lastTryAt: 0, result: 'late', ...status[id], from: table.detail ? day : from };
      }
      if (asked) host.log.info('dividend.rights', { table: table.id, asked });
      return { lastOkAt: now(), from: FOREVER };
    });
  };

  const saveMonth = async (month: string): Promise<string | undefined> => {
    const days = TOTAL_RETURN.parse(await request('TWSE', TOTAL_RETURN.month(month))).filter((d) => monthOf(d.day) === month);
    if (days.length) await host.storage.saveIndexDays(TOTAL_RETURN_INDEX, days);
    return days.at(-1)?.day;
  };
  /**
   * 報酬指數：當月的先用 OpenAPI；上次之後跨過月底的，那幾個月先問網頁報表。
   * OpenAPI 看到的是隔天清晨才換（2026-12-31 看的那一次是 05:24），18:00 問到的少當天：再問網頁報表，也沒有就過一陣子再來。
   */
  const refreshIndex = (status: Status, old: TableStatus | undefined) => async (): Promise<Partial<TableStatus> | 'empty' | 'late'> => {
    const at = now();
    const want = newest();
    const month = monthOf(today());
    const start = old?.through ? monthOf(old.through) : lastMonth(month);
    for (let m = start; m < month; m = nextMonth(m)) if (!(await saveMonth(m))) return 'empty';
    const days = TOTAL_RETURN.parse(await request(TOTAL_RETURN.latest.site, { url: TOTAL_RETURN.latest.url }));
    if (!days.length) return 'empty';
    await host.storage.saveIndexDays(TOTAL_RETURN_INDEX, days);
    let last = days.at(-1)!.day;
    if (want && last < want) last = [last, (await saveMonth(monthOf(want))) ?? ''].sort().at(-1)!;
    const seen = { through: [old?.through ?? '', last].sort().at(-1)!, from: old?.from ?? `${start}-01` };
    if (!want || last >= want) return { lastOkAt: at, ...seen };
    status[TOTAL_RETURN.id] = { ...old, lastTryAt: at, result: 'late', ...seen };
    return 'late';
  };

  const pastIndex = async (status: Status): Promise<boolean> => {
    const id = TOTAL_RETURN.id + PAST;
    while (status[TOTAL_RETURN.id]?.from && !isBackfilled(status[TOTAL_RETURN.id], TOTAL_RETURN.earliest)) {
      if (retryLater(status[id])) return !['blocked', 'network'].includes(status[id]!.result);
      const month = lastMonth(monthOf(status[TOTAL_RETURN.id]!.from!));
      const more = await attempt(status, id, async () => {
        if (!(await saveMonth(month))) return 'empty';
        status[TOTAL_RETURN.id] = { ...status[TOTAL_RETURN.id]!, from: `${month}-01` };
        return {};
      });
      if (!more) return false;
      if (status[id]!.result !== 'ok') return true;
    }
    return true;
  };

  /** 一個網站要做的，照先後；被擋、連不上就停在那裡。 */
  const lane = async (status: Status, venue: ShareTable['venue']): Promise<void> => {
    const forecasts = FORECAST_TABLES.filter((f) => f.venue === venue);
    for (const f of forecasts) {
      if (!due(status[f.id])) continue;
      await attempt(status, f.id, async () => {
        const at = now();
        const rows = f.parse(await request(f.site, { url: f.url }));
        // 還沒到的那幾天，以前有、現在沒有的：取消或改到別天了。
        const saved = await host.storage.saveShares(f.id, venue, rows, { from: addDays(today(), 1), to: FOREVER }, isSure(status[f.id]));
        if (!saved.ok) return saved.refused;
        return { lastOkAt: at, through: today() };
      });
    }
    const tables = SHARE_TABLES.filter((t) => t.venue === venue);
    for (const t of tables) if (due(status[t.id]) && !(await attempt(status, t.id, refresh(t, status[t.id])))) return;
    if (venue === 'TWSE') {
      if (due(status[TOTAL_RETURN.id]) && !(await attempt(status, TOTAL_RETURN.id, refreshIndex(status, status[TOTAL_RETURN.id])))) return;
      if (due(status[ETF_PAYOUTS.id]) && !(await attempt(status, ETF_PAYOUTS.id, async () => {
        const at = now();
        const notices = ETF_PAYOUTS.parse(await request('TWSE', { url: ETF_PAYOUTS.url }));
        if (!notices.length) return 'empty';
        await host.storage.saveNotices('TWSE', notices, []);
        return { lastOkAt: at, rows: notices.length };
      }))) return;
    }
    if (await early()) return;
    for (const t of tables) if (!(await past(status, t))) return;
    if (venue === 'TWSE' && !(await pastIndex(status))) return;
    for (const since of [addDays(today(), -RECENT_DAYS), undefined]) for (const t of tables) if (!(await details(status, t, since))) return;
    // 明細這一輪沒問完（讀不懂、被擋過還在等）就先不問這些。
    if (tables.some((t) => t.detail && (status[`${t.id}.detail`]?.result !== 'ok' || due(status[`${t.id}.detail`])))) return;
    for (const t of tables) if (!(await rights(status, t))) return;
  };

  const start = (): void => {
    if (current || stop.aborted) return;
    current = load().then((status) => Promise.all((['TWSE', 'TPEX'] as const).map((venue) => lane(status, venue).catch((error: unknown) => {
      if (!(error instanceof Pause)) throw error;
    })))).then(() => undefined, (error: unknown) => host.log.warn('dividend.tables-failed', { kind: error instanceof Error ? error.name : 'unknown' })).finally(() => { current = undefined; });
  };

  return {
    start,
    idle: () => current,
    async tick() {
      if (current || (looked !== undefined && now() >= looked && now() - looked < LOOK)) return;
      looked = now();
      if (!(await paused())) start();
    },
    async status(): Promise<ShareTablesStatus> {
      const [status, summary] = await Promise.all([load(), host.storage.shareSummary()]);
      const count = (id: string) => ({ rows: summary.sources[id]?.rows ?? 0, revisions: summary.sources[id]?.revisions ?? 0 });
      const tables: ShareTablesStatus['tables'] = [];
      for (const f of FORECAST_TABLES) tables.push({ id: f.id, ...status[f.id], ...count(f.id) });
      for (const t of SHARE_TABLES) {
        const { rights: rows = 0, priced = 0 } = summary.sources[rightsIn(t)] ?? {};
        const asked = status[`${t.id}.detail`]?.result;
        tables.push({ id: t.id, ...status[t.id], ...count(t.id), complete: isBackfilled(status[t.id], t.earliest) && !status[t.id]?.gaps?.length, ...(status[t.id + PAST] ? { past: status[t.id + PAST]!.result } : {}), ...(t.detail ? { details: (await host.storage.pendingShareDetails(t.id, Number.MAX_SAFE_INTEGER)).length } : {}), ...(asked ? { asked } : {}),
          ...(hasRights(t) ? { rights: { rows, priced, left: (await host.storage.pendingShareRights(rightsIn(t))).length } } : {}) });
      }
      tables.push({ id: ETF_PAYOUTS.id, rows: 0, revisions: 0, ...status[ETF_PAYOUTS.id] });
      const index = status[TOTAL_RETURN.id];
      const have = new Set((await host.storage.readIndexDays(TOTAL_RETURN_INDEX, '')).map((d) => d.day));
      const missing: string[] = [];
      if (index?.from && index.through) for (let day = index.from < TOTAL_RETURN.earliest ? TOTAL_RETURN.earliest : index.from; day <= index.through; day = addDays(day, 1)) if (!have.has(day) && options.isTradingDay(day) === true) missing.push(day);
      return { running: current !== undefined, tables, totalReturn: { ...index, days: have.size, missing, complete: isBackfilled(index, TOTAL_RETURN.earliest) } };
    },
  };
}
