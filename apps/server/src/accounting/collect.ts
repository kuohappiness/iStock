// 帳務的一次收集：用開好的帳務 shioaji 查該查的，存進資料庫（docs/tasks/accounting.md 3.4 第 3～6 點）。
// - 清單和它的明細一輪做完才一起存：明細的編號只在剛查完那份清單時有用。每一筆明細的代號、種類與股數要等於上一層，對不上就整輪重來；
//   兩輪都一樣地對不上，是券商就這樣給，照存（整理層會列成對不上）。
// - 看盤那支這段時間斷線了，下一次查詢以前就停下來登出：可能是我們多開一條連線擠掉的。只有之後補不回來的（keep）先查完再停：
//   斷線多半在登入的那一刻，重新登入又會擠一次，不先查就一直存不到。
// - 逾時、連線斷了就整次停：那一次的回應可能晚到，之後的明細會對到別份清單上。下一次重新登入再查，已經存的不重查。
// - 欄位和預期的不一樣照樣存原文（餘額與交割款隔天就沒有了），記下是哪個欄位；看不看得懂由整理層決定，修好之後重算就好。
// - 錯誤只記種類與狀態碼。帳號、代號、金額不進錯誤、不進 log。
import { SHIOAJI_VERSION } from '@istock/adapter-sinopac';
import type { ShioajiClient } from '@istock/adapter-sinopac';
import { sinopacKind } from '@istock/accounting';
import type { AccountProgress, AccountType as StoredType, Identity, Purpose, Query } from '@istock/accounting';
import { SOURCE } from './accounts.ts';
import type { Selector } from './accounts.ts';
import type { AccountingDb, StoredFetch } from './db.ts';
import { PACE_MS } from './probe.ts';
import { backfillNext, dayOf, realizedTo, monthEnd } from './schedule.ts';
import type { DueKind, Recheck, Slot } from './schedule.ts';
import { expectedFields, num, wrongFields } from './shape.ts';
import type { AccountType, Kind, Row } from './shape.ts';

/** 為什麼停下來。 */
/** refresh：插在收集裡查的「更新」逾時或被限流，這一支不能再用了；不是收集自己的失敗。 */
export type StopReason = 'cancelled' | 'limited' | 'ended' | 'timeout' | 'marketDropped' | 'refresh';
export class Stop extends Error {
  readonly reason: StopReason;
  /** 券商那邊一直沒回（不是程序自己結束）：下一次很可能卡在同一個地方。 */
  readonly hung: boolean;
  constructor(reason: StopReason, hung = false) { super(reason); this.reason = reason; this.hung = hung; }
}
/** 券商明確拒絕（例如沒簽同意書）：馬上再問也一樣。沒登入好、找不到、逾時、太快這幾種不算。 */
export const isRefused = (error: string): boolean => /^http-4(?!01|03|04|08|29)\d\d$/.test(error);

/** 帳務的回應：原文（存進資料庫），與一般的讀法（只拿來對明細）。 */
export interface Reply { text: string; value: unknown }
export const parseReply = (text: string, path: string): unknown => (path.startsWith('/api/v1/portfolio/') ? { text, value: JSON.parse(text) } satisfies Reply : JSON.parse(text));

const TYPES: Readonly<Record<AccountType, StoredType>> = { S: 'securities', F: 'futures', H: 'foreign' };
/** 每一種查詢：存成哪一種、叫哪個路徑、欄位照哪一種核對。one：回應是一個物件。 */
const PATHS: Readonly<Record<'balance' | 'settlements' | 'margin' | 'positions' | 'realized' | 'dividends', { path: string; kind: Kind; one?: true; lots?: { query: Query; path: string; kind: Kind } }>> = {
  balance: { path: 'account_balance', kind: 'balance', one: true },
  settlements: { path: 'settlements', kind: 'settlements' },
  margin: { path: 'margin', kind: 'margin', one: true },
  positions: { path: 'position_unit', kind: 'positions', lots: { query: 'position_lots', path: 'position_detail', kind: 'positionDetail' } },
  realized: { path: 'profit_loss', kind: 'realized', lots: { query: 'realized_lots', path: 'profit_loss_detail', kind: 'realizedDetail' } },
  dividends: { path: 'list_dividends', kind: 'dividends' },
};
const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
/** 過了午夜就換日、補不回來的。 */
export const PERISHABLE: ReadonlySet<string> = new Set(['balance', 'settlements', 'margin']);
/** 連續幾筆明細查不到就先不查了，那幾筆之後再補。 */
const LOT_FAILS = 3;
/** 對不上時整輪最多查幾次。 */
const ROUNDS = 3;

export interface Account { alias: string; type: AccountType; selector: Selector }
/** 欄位和預期不一樣：哪一種帳戶、哪一種查詢、哪個欄位（只會是 shape.ts 寫著的名稱）。 */
export interface FieldChange { type: AccountType; kind: Kind; field: string; /** 不是欄位變了：上面寫的日期不是那一天（day）、該有內容的卻是空的（empty）。照存，請使用者看。 */ why?: 'day' | 'empty' }
export interface CollectorOptions {
  client: ShioajiClient; db: AccountingDb; identities: Identity[];
  alive(): boolean; /** 開始收集之後，看盤那支斷過線。 */ marketDropped(): boolean; /** 斷了也要先查完的那幾種。 */ keep(kind: string): boolean; signal: AbortSignal; now(): number; sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** 看到的證券代號：拿去查是哪個市場。 */
  onCodes(codes: string[]): Promise<void>;
  /** 存之前問：資料庫還是空的時候，第一次查詢要用哪個編號（accounts.ts 的 DATABASE_NAME）。 */
  firstId(): Promise<string | undefined>;
  /** 上一次卡住的「代稱/哪一種」：這次明細倒過來查，卡住的那一筆才不會一直擋著後面的。 */
  stalled: ReadonlySet<string>;
  /** 每查一份清單以前叫一次：使用者按的「更新」在這裡插隊（collector.ts）。 */
  between?: (() => Promise<void>) | undefined;
}

const backfillKey = (alias: string) => `${alias}/backfill`;
const lotsKey = (alias: string, month: string) => `${alias}/lots/${month}`;

/** 這一輪明細對不對得上：代號、現股或融資融券（看得懂的話；同一種的不同寫法算一樣）與股數加總。 */
function mismatched(parent: Row, lots: readonly Row[]): boolean {
  const quantity = num(parent.quantity);
  // 上一層沒有這個欄位、讀不懂：沒得比，照存。
  if (quantity === undefined) return false;
  const differs = (a: unknown, b: unknown) => a !== undefined && b !== undefined && a !== b;
  if (lots.some((l) => differs(l.code, parent.code) || differs(sinopacKind(l.cond), sinopacKind(parent.cond)))) return true;
  return Math.abs(Math.abs(lots.reduce((n, l) => n + (num(l.quantity) ?? 0), 0)) - Math.abs(quantity)) > 1e-6;
}

export function createCollect(options: CollectorOptions) {
  const { client, db, identities, now } = options;
  const out = {
    requests: 0, failed: new Map<string, string>(), /** 查成功的「代稱/哪一種」，往回補的也算。 */ fine: new Set<string>(), changes: new Map<string, FieldChange>(), /** 有資料、核對過欄位的種類。 */ checked: new Set<string>(),
    /** 現在在查「代稱/哪一種」（往回補是「代稱/backfill」、補明細是「代稱/lots/月份」）；查成功的；補了還是沒齊、下次換別的月份先補的。 */
    current: '', done: new Set<string>(), again: new Set<string>(),
  };
  let lastAt = -Infinity;

  const ask = async (path: string, body: Record<string, unknown>, one: boolean, keep = false): Promise<{ ok: true; text: string; rows: Row[]; at: number } | { ok: false; error: string; at: number }> => {
    const wait = lastAt + PACE_MS - performance.now();
    if (wait > 0) await options.sleep(wait, options.signal);
    if (options.signal.aborted) throw new Stop('cancelled');
    if (!keep && options.marketDropped()) throw new Stop('marketDropped');
    if (!options.alive()) throw new Stop('ended');
    lastAt = performance.now();
    out.requests++;
    const got = await client.post<Reply>(`/api/v1/portfolio/${path}`, body);
    const at = now();
    if (got.ok) {
      const { text, value } = got.value;
      const rows = one ? (isRow(value) ? [value] : undefined) : Array.isArray(value) && value.every(isRow) ? value as Row[] : undefined;
      return rows ? { ok: true, text, rows, at } : { ok: false, error: 'shape', at };
    }
    const { error } = got;
    if (options.signal.aborted) throw new Stop('cancelled');
    if (!options.alive()) throw new Stop('ended');
    if (error.kind === 'http' && error.status === 429) throw new Stop('limited');
    if (error.kind === 'timeout' || error.kind === 'network') throw new Stop('timeout', error.kind === 'timeout');
    return { ok: false, error: error.kind === 'http' ? `http-${error.status}` : error.kind, at };
  };
  const check = (type: AccountType, kind: Kind, rows: readonly Row[]) => {
    if (rows.length) out.checked.add(`${type}.${kind}`);
    for (const field of wrongFields(rows, expectedFields(kind, type))) out.changes.set(`${type}.${kind}.${field}`, { type, kind, field });
  };

  interface Wanted { purpose: Purpose; tradingDay?: string; from?: string; to?: string; /** 過了這個時間（毫秒）查到的不能存。 */ until?: number }
  /** error 沒查到的原因；details 是清單存了、有的明細沒查到（gaveUp：連續查不到、後面的沒再查）。 */
  interface Collected { ok: boolean; error?: string; gaveUp?: boolean }
  /**
   * 查一種、存一種（有明細的連明細）。
   * 庫存的明細每一筆都查；已實現的只查資料庫裡還沒齊的那幾筆。
   */
  const collect = async (account: Account, what: keyof typeof PATHS, wanted: Wanted): Promise<Collected> => {
    await options.between?.();
    const { path, kind, one, lots: detail } = PATHS[what];
    const { type, alias } = account;
    const selector = { ...account.selector };
    const share = detail !== undefined;
    const { until, ...condition } = wanted;
    const base = { source: SOURCE, account: alias, accountType: TYPES[type], purpose: wanted.purpose, clientVersion: SHIOAJI_VERSION, ...(share ? { unit: 'Share' } : {}) };
    const fetchOf = (at: number, rest: Partial<StoredFetch>): StoredFetch => ({ ...base, query: what, ...condition, fetchedAt: Math.round(at * 1000), ...(one ? { one } : {}), ...rest });
    const note = (error: string): Collected => { out.failed.set(`${alias}/${what}`, error); return { ok: false, error }; };
    const tooLate = (at: number) => until !== undefined && at >= until;
    const save = async (list: StoredFetch, lots: { seq: number; fetch: StoredFetch }[]) => db.call('save', { list, lots, identities, id: await options.firstId() });
    const failed = async (error: string, at: number): Promise<Collected> => { await save(fetchOf(at, { error }), []); return note(error); };

    let before: string | undefined;
    for (let round = 1; ; round++) {
      const list = await ask(path, { ...selector, ...(share ? { unit: 'Share' } : {}), ...(wanted.from ? { begin_date: wanted.from, end_date: wanted.to } : {}) }, one === true, options.keep(what));
      if (tooLate(list.at)) return note('tooLate');
      if (!list.ok) return failed(list.error, list.at);
      const { rows } = list;
      check(type, kind, rows);
      const written = type === 'S' && what === 'balance' && wanted.tradingDay !== undefined ? /^(\d{4})[-/]?(\d\d)[-/]?(\d\d)/.exec(String(rows[0]!.date ?? '')) : null;
      if (written && written.slice(1).join('-') !== wanted.tradingDay) out.changes.set(`${type}.${kind}.day`, { type, kind, field: 'date', why: 'day' });
      if (type === 'S' && what === 'settlements' && !rows.length) out.changes.set(`${type}.${kind}.empty`, { type, kind, field: 'date', why: 'empty' });
      if (what === 'balance' && typeof rows[0]!.errmsg === 'string' && rows[0]!.errmsg.trim() !== '') return failed('errmsg', list.at);
      const lots: { seq: number; fetch: StoredFetch }[] = [];
      let missing = 0;
      let fails = 0;
      const wrong: string[] = [];
      let hung: Stop | undefined;
      if (detail) {
        if (type === 'S') await options.onCodes(rows.flatMap((r) => (typeof r.code === 'string' ? [r.code] : [])));
        // 當天賣光、還列著的 0 股沒有明細。
        const seqs = what === 'positions' ? rows.flatMap((r, seq) => (type === 'S' && num(r.quantity) === 0 ? [] : [seq])) : await db.call('needsLots', { source: SOURCE, account: alias, text: list.text });
        if (options.stalled.has(out.current)) seqs.reverse();
        for (const seq of seqs) {
          if (hung || fails >= LOT_FAILS) { missing++; continue; }
          const parent = rows[seq]!;
          const got = await ask(detail.path, { ...selector, detail_id: type === 'H' && what === 'realized' ? parent.detail_id : parent.id, unit: 'Share' }, false, options.keep(what)).catch((error: unknown) => {
            // 一筆明細一直沒回：前面查好的先存，這一筆與後面的算沒查到，存完就停。不存的話，下次又卡在這裡，永遠存不到。
            if (!(error instanceof Stop) || !error.hung) throw error;
            hung = error;
            return { ok: false as const, error: 'timeout', at: now() };
          });
          if (tooLate(got.at)) { const late = note('tooLate'); if (hung) throw hung; return late; }
          const { from: _f, to: _t, tradingDay: _d, ...own } = fetchOf(got.at, {});
          if (!got.ok) { fails++; missing++; lots.push({ seq, fetch: { ...own, query: detail.query, error: got.error } }); continue; }
          fails = 0;
          check(type, detail.kind, got.rows);
          if (mismatched(parent, got.rows)) wrong.push(`${seq} ${got.text}`);
          lots.push({ seq, fetch: { ...own, query: detail.query, text: got.text } });
        }
      }
      // 對不上：整輪作廢、重查。和上一輪一模一樣地對不上，或查了好幾輪，就照存。
      const signature = wrong.length ? JSON.stringify([list.text, wrong]) : undefined;
      if (!hung && signature !== undefined && signature !== before && round < ROUNDS) { before = signature; continue; }
      if (hung && wrong.length) { note('timeout'); throw hung; }
      const saved = await save(fetchOf(list.at, { text: list.text }), lots);
      if (hung) { note('timeout'); throw hung; }
      if (saved.stored === 'rejected') return note('identity');
      if (missing) return { ...note('details'), gaveUp: fails >= LOT_FAILS };
      out.failed.delete(`${alias}/${what}`);
      out.fine.add(`${alias}/${what}`);
      return { ok: true };
    }
  };

  return {
    out,
    /** 按「更新」：只查庫存清單，記成 manual。不碰上面 out 裡收集的成功、失敗與卡住的紀錄。 */
    async holdings({ alias, type, selector }: Account): Promise<{ ok: true } | { ok: false; error: string }> {
      const { path } = PATHS.positions;
      const list = await ask(path, { ...selector, unit: 'Share' }, false);
      if (list.ok) await options.onCodes(list.rows.flatMap((r) => (typeof r.code === 'string' ? [r.code] : [])));
      const fetch: StoredFetch = { source: SOURCE, account: alias, accountType: TYPES[type], purpose: 'manual', clientVersion: SHIOAJI_VERSION, unit: 'Share', query: 'positions', fetchedAt: Math.round(list.at * 1000), ...(list.ok ? { text: list.text } : { error: list.error }) };
      const { stored } = await db.call('save', { list: fetch, lots: [], identities, id: await options.firstId() });
      return !list.ok ? { ok: false, error: list.error } : stored === 'rejected' ? { ok: false, error: 'identity' } : { ok: true };
    },
    /** 這一段該查的：缺的那幾種，與要再查一次的可疑。 */
    async daily(slot: Slot, account: Account, due: readonly DueKind[], ranges: readonly { from: string; to: string }[], usDay: string | undefined, recheck: readonly Recheck[]): Promise<void> {
      const purpose = (): Purpose => (dayOf(now()) === slot.day ? 'daily' : 'late');
      const tradingDay = account.type === 'H' ? usDay : slot.day;
      const on = (kind: DueKind) => { out.current = `${account.alias}/${kind}`; };
      const done = (got: Collected) => { if (got.ok) out.done.add(out.current); };
      const query = async (kind: DueKind) => {
        on(kind);
        if (kind === 'realized') {
          // 照先後查，清單查不到就停：下次從那裡接著，中間不會有洞。
          for (const range of ranges) {
            const got = await collect(account, 'realized', { purpose: purpose(), ...range });
            done(got);
            if (!got.ok && got.gaveUp !== false) break;
          }
          // 股利在已實現之後、另外記：它一直不回，不會擋住已實現。
          if (account.type === 'H') {
            out.current = `${account.alias}/dividends`;
            done(await collect(account, 'dividends', { purpose: purpose(), from: `${Number(dayOf(now()).slice(0, 4)) - 2}-01-01`, to: realizedTo(now()) }));
          }
        } else if (tradingDay !== undefined) {
          // 餘額、交割款、保證金過了午夜就換日，不能當成前一天的。
          const midnight = dayOf(now()) !== slot.day;
          if (kind !== 'positions' && midnight) { out.failed.set(`${account.alias}/${kind}`, 'tooLate'); return; }
          done(await collect(account, kind, { purpose: purpose(), tradingDay, until: kind === 'positions' ? slot.until : Math.min(slot.until, Date.parse(`${slot.day}T16:00:00Z`)) }));
        }
      };
      // 補不回來的最先查。
      for (const kind of due) if (options.keep(kind)) await query(kind);
      for (const r of recheck) {
        on(r.what);
        if (r.what === 'realized') await collect(account, 'realized', { purpose: purpose(), from: r.from, to: r.to });
        else await collect(account, 'positions', { purpose: purpose(), tradingDay: r.day, until: slot.until });
      }
      for (const kind of due) if (!options.keep(kind)) await query(kind);
    },
    /** 往回補一個月。清單存了、只有幾筆明細沒查到的也算補過：那幾筆之後另外補（missingLots）。 */
    async backfill(account: Account, range: { from: string; to: string }): Promise<{ ok: boolean; error?: string | undefined }> {
      out.current = backfillKey(account.alias);
      // 每天的已實現查到了沒，另外記：很早的那個月被拒絕，不能讓今天的不再重試。
      const key = `${account.alias}/realized`;
      const [error, fine] = [out.failed.get(key), out.fine.has(key)];
      try {
        const got = await collect(account, 'realized', { purpose: 'backfill', ...range });
        return { ...got, ok: got.ok || got.gaveUp === false };
      } finally {
        if (error === undefined) out.failed.delete(key); else out.failed.set(key, error);
        if (!fine) out.fine.delete(key);
      }
    },
    /** 再補一次一個月裡沒查齊的明細。 */
    async lots(account: Account, month: string, range: { from: string; to: string }): Promise<{ ok: boolean; error?: string | undefined }> {
      out.current = lotsKey(account.alias, month);
      const got = await collect(account, 'realized', { purpose: 'backfill', ...range });
      (got.ok ? out.done : out.again).add(out.current);
      return got;
    },
  };
}
export type Collect = ReturnType<typeof createCollect>;

export interface BackfillOptions {
  collect: Collect; db: AccountingDb; signal: AbortSignal; accounts: readonly Account[]; progress: readonly AccountProgress[];
  /** 過了這個時間就停，下次接著。 */
  until: number; now(): number;
  /** 價格寫法核對過了。沒有的話每補一個月就核對一次。 */
  checked: boolean;
  /** 券商不給更早的了（同一個月被拒絕好幾次），或這一次不用再試。 */
  finished(alias: string): boolean;
  /** 往回補幾年；沒給是 BACKFILL_YEARS。 */
  years?: number | undefined;
  progressText(text: string): void;
  stalled: ReadonlySet<string>;
}
export interface BackfillResult {
  end: 'done' | 'later' | 'failed' | 'prices';
  /** 這一支 shioaji 不能再用了（逾時、結束、被限流）。 */
  stopped?: StopReason;
  /** 停在哪個帳戶、哪個月、為什麼。一個帳戶沒查到，別的帳戶照補。 */
  failed: { alias: string; month: string; error: string; /** 是補那個月的明細，不是往回補到那個月。 */ lots?: true }[];
  prices?: { same: number; near: number; other: number };
}
/** 💡 價格寫法最多往前看幾個月：還是沒有兩邊都看得到的，就不等了。 */
const PRICE_MONTHS = 6;
/** 💡 往回補的明細沒查到的，每次收集最多再補幾個月。 */
const LOT_MONTHS = 3;

/** 往回補（規格 3.4 第 4 點）：一個帳戶一個月一個月往回，斷了照資料庫接著補。 */
export async function runBackfill(o: BackfillOptions): Promise<BackfillResult> {
  let prices: BackfillResult['prices'];
  let checked = o.checked;
  /** 回 true：兩邊寫法不一樣，不能再補。 */
  const comparePrices = async (months: number): Promise<boolean> => {
    if (checked) return false;
    await o.db.call('rebuild', undefined);
    prices = await o.db.call('prices', undefined);
    if (prices.near > 0) return true;
    if (prices.same > 0 || months >= PRICE_MONTHS) checked = true;
    return false;
  };
  const failed: BackfillResult['failed'] = [];
  const result = (end: BackfillResult['end'], stopped?: StopReason): BackfillResult => ({ end, failed, ...(stopped ? { stopped } : {}), ...(prices ? { prices } : {}) });
  /** 查一個月。這一支不能再用了，回為什麼。 */
  const ask = async (account: Account, month: string, query: () => ReturnType<Collect['backfill']>, lots?: true): Promise<Awaited<ReturnType<Collect['backfill']>> & { stopped?: StopReason }> => {
    try { return await query(); } catch (error) {
      if (!(error instanceof Stop) || error.reason === 'cancelled') throw error;
      if (error.reason !== 'refresh') failed.push({ alias: account.alias, month, error: error.reason, ...(lots ? { lots } : {}) });
      return { ok: false, stopped: error.reason };
    }
  };
  const progressOf = (account: Account) => o.progress.find((p) => p.account === account.alias);
  /** 回東西：整次往回補到這裡為止。 */
  const history = async (account: Account): Promise<BackfillResult | undefined> => {
    let realized = progressOf(account)?.realized;
    if (await comparePrices(0)) return result('prices');
    if (o.finished(account.alias)) return undefined;
    for (let count = 1; ; count++) {
      const range = backfillNext(realized, o.years);
      if (!range) return undefined;
      if (o.now() >= o.until) return result('later');
      const month = range.from.slice(0, 7);
      o.progressText(`${account.alias}：往回補 ${month}`);
      const got = await ask(account, month, () => o.collect.backfill(account, range));
      if (got.stopped) return result('failed', got.stopped);
      if (!got.ok) { failed.push({ alias: account.alias, month, error: got.error ?? 'unknown' }); return undefined; }
      realized = { ...realized!, from: range.from };
      if (account.type === 'S' && await comparePrices(count)) return result('prices');
    }
  };
  const lots = async (account: Account, month: string): Promise<BackfillResult | undefined> => {
    if (o.now() >= o.until) return result('later');
    const [last, today] = [monthEnd(`${month}-01`), realizedTo(o.now())];
    // 補了還是沒齊的不算往回補失敗：狀態另外列還有幾個月。
    const { stopped } = await ask(account, month, () => o.collect.lots(account, month, { from: `${month}-01`, to: last < today ? last : today }), true);
    return stopped && result('failed', stopped);
  };
  // 上一次卡住或沒補齊的排最後，照卡住的先後輪流；只有證券帳戶兩邊都看得到價格，先補它。
  const order = [...o.stalled];
  const turn = (key: string) => order.indexOf(key);
  const jobs = [
    ...[...o.accounts].sort((a, b) => Number(b.type === 'S') - Number(a.type === 'S')).map((account) => ({ key: backfillKey(account.alias), run: () => history(account) })),
    ...o.accounts.flatMap((account) => (progressOf(account)?.missingLots ?? []).map((month) => ({ key: lotsKey(account.alias, month), run: () => lots(account, month) })).sort((a, b) => turn(a.key) - turn(b.key)).slice(0, LOT_MONTHS)),
  ].sort((a, b) => turn(a.key) - turn(b.key));
  for (const job of jobs) {
    const end = await job.run();
    if (end) return end;
  }
  return result(failed.length ? 'failed' : 'done');
}
