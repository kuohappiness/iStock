// 帳務探針的查詢與判斷（docs/tasks/accounting.md 第 0 段的 10 個問題）。用戶端由呼叫的人給（command.ts：帳務專用的 shioaji，確認過才給）。
// - 回的結果只有：我們自己定的字、個數、日期、認得的欄位名稱與類別（shape.ts）。金額、股數、代號、帳號、姓名、委託書號不回、不進 log、不存；
//   查到的內容只在這一次的記憶體裡，算完就丟。
// - 某一種查詢失敗，其他的照查（AC-0-3）；同一種連續 3 次失敗就不再查那一種；一個帳戶都查不到不拖累別的帳戶。
//   每個帳戶的每一種都查不到、被限流（429）、它結束了、超過時間就整個停，已經查到的照樣回。
// - 庫存、已實現與兩種明細一律指定 unit=Share（AC-0-2）；明細的編號只在剛查完清單時有用，查完一份清單馬上查它的明細。
// - 查詢之間至少隔 PACE_MS：官方是每 5 秒 25 次，這裡只用到一半以下。
import type { ClientError, ShioajiClient } from '@istock/adapter-sinopac';
import { errorOf, pageContracts } from '../sources/probe-kit.ts';
import { acrossDays, bump, classCounts, columnHashes, duplicateGroups, expectedFields, fieldsReport, num, readDate } from './shape.ts';
import type { AccountType, Counts, DateForm, Fields, Kind, Row } from './shape.ts';

export const PACE_MS = 500;
/** 整個探針最多跑多久。 */
export const PROBE_MAX_MS = 15 * 60_000;
/** 往回查：連續這麼多個月是空的就停；最多查幾個月（15 年）。 */
const EMPTY_MONTHS = 24;
const MAX_MONTHS = 180;
/**
 * 每個帳戶最多看幾檔庫存、幾筆已實現的明細。已實現的每一種（現股、融資、融券……）先看 KIND_DETAILS 筆，一個月最多 DETAILS_PER_MONTH 筆；
 * 夠了之後每個月再看 1 筆，分散到每一年。最近 OPEN_MONTHS 個月裡還有庫存的那幾檔多看 OPEN_DETAILS 筆：找賣掉一部分的批。
 */
const MAX_POSITION_DETAILS = 80;
const MAX_REALIZED_DETAILS = 160;
const KIND_DETAILS = 15;
const DETAILS_PER_MONTH = 6;
const OPEN_MONTHS = 2;
const OPEN_DETAILS = 20;
/** 剛登入時等行情連線：最多再問幾次、隔多久。 */
const HEALTH_TRIES = 10;
const HEALTH_WAIT_MS = 2_000;
const KIND_FAILS = 3;
/** 三次比的「最近的已實現」從第 1 次那天往前幾天查起。 */
const RECENT_DAYS = 7;

export type StopReason = 'cancelled' | 'tooLong' | 'limited' | 'ended' | 'failing';
class Stop extends Error {
  readonly reason: StopReason;
  constructor(reason: StopReason) { super(reason); this.reason = reason; }
}

/** 一種查詢：送了幾次、成功幾次、一共幾筆、每一種錯誤幾次（錯誤只有種類、狀態碼與我們歸的類）。 */
export interface KindReport { calls: number; ok: number; rows: number; errors: Counts; fields?: Fields }
export interface DateReport { forms: Partial<Record<DateForm, number>>; first?: string; last?: string; today: number; future: number; weekend: number }

export interface PositionsReport {
  rows: number; direction: Counts; cond: Counts;
  /** 股數是 1000 的倍數、小於 1000、兩種混在同一列（1,234 這種）各幾列。 */
  lots: { whole: number; odd: number; mixed: number };
  /** 同一檔出現兩列以上的有幾檔（整股與零股分開回、或現股與融資都有）。 */
  splitCodes: number;
  /** 代號、現股或融資融券、方向合起來重複幾組。 */
  duplicates: number;
  /** 台股：券商給的未實現扣了哪幾項（costParts），照種類分，各幾檔（一檔可能不只一種）。 */
  unrealized: Record<string, Counts>;
}
export interface LotsReport {
  positions: number; checked: number; empty: number; rows: number;
  /** 明細的股數加總等於上一層的有幾檔；明細的代號和上一層不一樣的有幾列。 */
  sumEqual: number; codeMismatch: number; pnlEqual: number;
  date: DateReport; direction: Counts; cond: Counts;
  /** 價格是 0（可能是配股）、手續費是 0、除權息欄位不是 0 的各幾列。 */
  zeroPrice: number; zeroFee: number; exDividend: number;
  /** 手續費比這批股數該有的（0.1425%，最低 20 元）還多的有幾列：可能寫的是賣掉一部分之前的。 */
  feeOver: number;
  /** 賣掉過一部分的批（同一天、同代號、同委託書號在已實現的明細裡也有）：幾列、其中手續費多於剩下股數該有的幾列。只有第 1 次與試跑有。 */
  partial?: { rows: number; feeOver: number };
  duplicates: { dateSeq: number; dateSeqPrice: number; all: number }; seqAcrossDays: number;
}
export interface RealizedReport {
  months: number; monthsWithRows: number; rows: number;
  /** 停在哪裡：emptyMonths 連續 24 個月空的、maxMonths 查到上限、errors 連續失敗。 */
  end: 'emptyMonths' | 'maxMonths' | 'errors' | 'unfinished';
  firstMonth?: string; date: DateReport; outOfRange: number; cond: Counts; lots: { whole: number; odd: number; mixed: number };
  duplicates: { dateCodeSeq: number; plusPriceQuantity: number; all: number }; seqAcrossDays: number;
  /** 一次查一年、三年：筆數和分月加起來一不一樣。 */
  long: Record<'year' | 'threeYears', { ok: boolean; rows?: number; monthly?: number; same?: boolean; error?: string }>;
}
export interface RealizedLotsReport {
  checked: number; empty: number; rows: number; sumEqual: number; codeMismatch: number;
  tradeType: Counts; cond: Counts; date: DateReport;
  /** 當沖的那幾列：建立日和平倉的日期同一天的有幾列。 */
  dayTradeSameDay: number; dayTradeRows: number;
  /** 台股：照種類（現股、融資、融券、當沖）分。 */
  byKind: Record<string, {
    checked: number;
    /** 損益扣了哪幾項（costParts），各幾筆（一筆可能不只一種）。 */
    pnl: Counts;
    /** 成本欄是什麼；手續費加總是建立金額的幾 %、稅加總是賣出金額的幾 %（分級）。 */
    cost: Counts; fee: Counts; tax: Counts;
  }>;
  duplicates: { dateSeq: number; dateSeqPrice: number; all: number };
}
export interface AccountReport {
  label: string; type: AccountType; signed: boolean | null;
  kinds: Partial<Record<Kind, KindReport>>;
  balance?: { errmsg: boolean; date: DateForm };
  settlements?: { t: Counts; date: DateReport };
  positions?: PositionsReport; lots?: LotsReport; realized?: RealizedReport; realizedLots?: RealizedLotsReport;
  /** 最近的已實現（第 1 次那天的前 7 天到今天）有幾筆、日期是第 1 次那天的有幾筆。 */
  recent?: { rows: number; onFirstDay: number };
}
export interface ProbeReport {
  accounts: Record<AccountType | 'other', number>;
  accountsError?: string;
  /** 剛開始與結束時 shioaji 說自己和永豐的（行情）連線。 */
  health: { start: string; end: string };
  connections?: number;
  detail: AccountReport[];
  /** 庫存與已實現的台股代號：各在哪個市場、查不到的有幾檔；代號清單查成了沒有。 */
  codes?: { listOk: boolean; listTruncated: boolean; total: number; found: Counts };
  requests: number; seconds: number;
  stopped?: StopReason;
}
/** 三次之間比的：每個帳戶每一種幾筆、每個欄位的雜湊。 */
export type Fingerprint = Record<string, { rows: number; columns: Record<string, string> }>;

export interface ProbeOptions {
  client: Pick<ShioajiClient, 'get' | 'post'>;
  /** full：全部；light：只查會跟著時間變的（第 2、3 次）。 */
  mode: 'full' | 'light';
  /** 系統時鐘的台北日期。 */
  today: string;
  /** 雜湊用的隨機值。 */
  salt: string;
  /** 三次的第 1 次是哪一天：最近的已實現都從這一天的前 7 天查起，三次才比得起來。 */
  firstDay: string;
  /** 帳務的 shioaji 還在跑嗎。 */
  alive(): boolean;
  signal?: AbortSignal | undefined;
  progress?(text: string): void;
  nowMs?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  maxMs?: number | undefined;
}
export interface ProbeOutcome {
  report: ProbeReport;
  fingerprint: Fingerprint;
  /** 不能出現在任何輸出裡的字：只給 command.ts 檢查輸出與掃 log，不回、不存。 */
  identifiers: Identifiers;
}
export interface Identifiers { account: string[]; person: string[]; name: string[]; /** 分公司代碼。 */ branch: string[] }

/** 錯誤歸成一句：種類、狀態碼、列過的錯誤碼，加上我們認得的原因；原文不回。 */
export function errorLabel(error: ClientError): string {
  const e = errorOf(error);
  const text = error.kind === 'http' ? `${error.code ?? ''} ${error.message ?? ''}` : '';
  const why = /session|established/i.test(text) ? '，行情連線沒建立' : e.status === 401 || e.status === 403 || /permission|unauthori[sz]ed|forbidden/i.test(text) ? '，權限' : '';
  return `${e.kind === 'http' ? `HTTP ${e.status}${e.code ? ` ${e.code}` : ''}` : e.kind}${why}`;
}

const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const dayAdd = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** 往前第 back 個月的第一天與最後一天（這個月的最後一天是今天）。 */
export function monthRange(today: string, back: number): { begin: string; end: string } {
  const [y, m] = [Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - back];
  const first = (offset: number) => new Date(Date.UTC(y, m + offset, 1)).toISOString().slice(0, 10);
  return { begin: first(0), end: back === 0 ? today : dayAdd(first(1), -1) };
}
export function dateReport(rows: readonly Row[], field: string, today: string): DateReport {
  const out: DateReport = { forms: {}, today: 0, future: 0, weekend: 0 };
  for (const row of rows) {
    const { form, day } = readDate(row[field]);
    out.forms[form] = (out.forms[form] ?? 0) + 1;
    if (day === undefined) continue;
    if (out.first === undefined || day < out.first) out.first = day;
    if (out.last === undefined || day > out.last) out.last = day;
    if (day === today) out.today++;
    if (day > today) out.future++;
    if ([0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay())) out.weekend++;
  }
  return out;
}
const lotSplit = (rows: readonly Row[]) => {
  const out = { whole: 0, odd: 0, mixed: 0 };
  for (const row of rows) {
    const q = Math.abs(num(row.quantity) ?? 0);
    if (q === 0) continue;
    if (q % 1000 === 0) out.whole++; else if (q < 1000) out.odd++; else out.mixed++;
  }
  return out;
};
const sum = (rows: readonly Row[], field: string) => rows.reduce((a, r) => a + (num(r[field]) ?? 0), 0);
const near = (a: number, b: number, tolerance = 2) => Math.abs(a - b) <= tolerance;
/** 股數相等：美股有小數。 */
const same = (a: number, b: number) => Math.abs(a - b) < 1e-6;
/** 證券庫存的一批：price 是整批的付出成本（融資的可能只寫自備款，加上融資金額才是最多的）；已實現的明細才是單價。 */
const feeOver = (row: Row) => (num(row.fee) ?? 0) > Math.max(20, ((num(row.price) ?? 0) + (num(row.margintrading_amt) ?? 0)) * 0.001425) + 1;
const short = (row: Row) => row.cond === 'ShortSelling' || row.cond === 'SBLShort' || row.cond === 'SBLShortPriceExempt' || row.direction === 'Sell';

/** 損益裡扣掉（或加上）的一項：名稱是我們自己定的字。 */
type Part = readonly [name: string, amount: number];
/** 每一項四捨五入或無條件捨去差的元數。 */
const toleranceOf = (lots: readonly Row[]) => 3 + 2 * lots.length;

const CLOSE_FEE = '估的平倉手續費';

/**
 * 問題 5、9：毛利和券商給的損益差多少，是哪幾項加起來（把每一種組合都算一次）。回對得上的那幾種組合，照我們自己定的字寫。
 * 有一項小到和誤差差不多的不猜（有沒有扣看不出來）；對得上的組合太多（超過 3 種）也不猜。
 */
export function costParts(gross: number, pnl: number, parts: readonly Part[], tolerance: number): string[] {
  const useful = parts.filter(([, amount]) => amount !== 0);
  if (!useful.length || useful.some(([, amount]) => Math.abs(amount) <= tolerance)) return ['分不出來'];
  const found: string[] = [];
  for (let mask = 0; mask < 2 ** useful.length; mask++) {
    const picked = useful.filter((_, i) => mask & (1 << i));
    // 平倉的手續費只有一筆：沒打折和打折的不會一起扣。
    if (picked.filter(([name]) => name.startsWith(CLOSE_FEE)).length > 1) continue;
    if (near(gross - pnl, picked.reduce((a, [, amount]) => a + amount, 0), tolerance)) found.push(picked.length ? `扣${picked.map(([name]) => name).join('＋')}` : '沒扣');
  }
  return found.length === 0 ? ['對不上'] : found.length > 3 ? ['分不出來'] : found;
}

/** 證交稅：股票 0.3%，現股當沖減半（資券當沖不減）；ETF、ETN、權證、存託憑證（91 開頭）0.1%，債券 ETF 停徵。 */
const taxRate = (code: unknown, halved: boolean): number => {
  const c = typeof code === 'string' ? code : '';
  if (/^00.*B$/.test(c)) return 0;
  if (c.startsWith('00') || c.startsWith('91') || /^(0[2-8]|7[0-3]).{4}$/.test(c)) return 0.001;
  return halved ? 0.0015 : 0.003;
};
const FEE_RATE = 0.001425;
const fullFee = (amount: number) => Math.max(20, amount * FEE_RATE);

/**
 * 平倉（或照現價平倉）那一邊沒有給、要自己估的：稅（taxRate），與手續費（0.1425%、最低 20 元；
 * 另一種照建立時那幾批打的折扣）。openFee 比建立時那幾批該有的（一批至少 20 元）多很多時，表示平倉的手續費已經算在裡面，就不估。
 */
function estimated(lots: readonly Row[], o: { code: unknown; closeAmount: number; tax: number; shortSide: boolean; halved: boolean; tolerance: number }): Part[] {
  const [openAmount, openFee] = [amountOf(lots), sum(lots, 'fee')];
  const out: Part[] = [];
  const sold = o.shortSide ? openAmount : o.closeAmount;
  if (o.tax === 0) out.push(['估的賣出稅', Math.floor(sold * taxRate(o.code, o.halved))]);
  if (openFee > lots.reduce((a, l) => a + fullFee(amountOf([l])), 0) * 1.5) return out;
  out.push([`${CLOSE_FEE}（沒打折）`, fullFee(o.closeAmount)]);
  const discounted = openAmount > 0 ? o.closeAmount * (openFee / openAmount) : 0;
  if (!near(discounted, fullFee(o.closeAmount), o.tolerance)) out.push([`${CLOSE_FEE}（照建立時的折扣）`, discounted]);
  return out;
}
const amountOf = (rows: readonly Row[]) => rows.reduce((a, l) => a + (num(l.price) ?? 0) * Math.abs(num(l.quantity) ?? 0), 0);

/** 問題 9：庫存的未實現扣了哪幾項；要有這一檔的明細（手續費在明細裡）。 */
export function unrealizedParts(row: Row, held: readonly Row[]): string[] {
  // 庫存的每一批寫的是整批的付出成本，換成和已實現的明細一樣的單價；融資的寫的是自備款時，加上融資金額才接近均價乘股數。
  const [whole, paid, loan] = [Math.abs((num(row.price) ?? 0) * (num(row.quantity) ?? 0)), sum(held, 'price'), sum(held, 'margintrading_amt')];
  const withLoan = Math.abs(paid + loan - whole) < Math.abs(paid - whole);
  const lots = held.map((lot): Row => ({ ...lot, price: ((num(lot.price) ?? 0) + (withLoan ? num(lot.margintrading_amt) ?? 0 : 0)) / Math.abs(num(lot.quantity) || 1) }));
  const [q, price, last, pnl] = [num(row.quantity), num(row.price), num(row.last_price), num(row.pnl)];
  if (q === undefined || price === undefined || last === undefined || pnl === undefined || q === 0) return ['缺欄位'];
  const [openAmount, closeAmount] = [amountOf(lots), last * Math.abs(q)];
  const tolerance = toleranceOf(lots);
  const [openFee, interest] = [sum(lots, 'fee'), sum(lots, 'interest')];
  const isShort = short(row);
  return costParts(isShort ? openAmount - closeAmount : closeAmount - openAmount, pnl, [
    ['手續費欄', openFee], ['利息欄', isShort ? -interest : interest],
    ...estimated(lots, { code: row.code, closeAmount, tax: 0, shortSide: isShort, halved: false, tolerance }),
  ], tolerance);
}

/** 問題 5：已實現的損益和明細對不對得平：扣了哪幾欄、哪幾項明細沒有給要自己估。上一層的價格是平倉價，明細的是建立時的。 */
export function realizedParts(parent: Row, lots: readonly Row[]): string[] {
  const [q, price, pnl] = [num(parent.quantity), num(parent.price), num(parent.pnl)];
  if (q === undefined || price === undefined || pnl === undefined) return ['缺欄位'];
  const [openAmount, closeAmount] = [amountOf(lots), price * Math.abs(q)];
  const tolerance = toleranceOf(lots);
  const [openFee, tax, interest] = [sum(lots, 'fee'), sum(lots, 'tax'), sum(lots, 'interest')];
  const dayTrade = lots.length > 0 && lots.every((l) => l.trade_type === 'DayTrade');
  const parts = (shortSide: boolean) => costParts(shortSide ? openAmount - closeAmount : closeAmount - openAmount, pnl, [
    ['手續費欄', openFee], ['稅欄', tax], ['利息欄', short(parent) ? -interest : interest], ['借券費欄', sum(lots, 'shortselling_fee')],
    ...estimated(lots, { code: parent.code, closeAmount, tax, shortSide, halved: dayTrade && parent.cond === 'Cash', tolerance }),
  ], tolerance);
  const found = parts(short(parent));
  if (!(dayTrade || short(parent)) || found[0] !== '對不上') return found;
  // 現股當沖先賣後買的，種類還是現股；融券的上一層也可能是賣出價、明細是買回價。都反過來再算一次。
  const other = parts(!short(parent));
  return other[0] === '對不上' ? found : other.map((name) => `${short(parent) ? '上一層是賣出價' : '先賣後買'}：${name}`);
}
/** 成本欄是什麼：價格乘股數、再加手續費，或別的（例如融資的自備款）。 */
export function costClass(lots: readonly Row[]): string {
  const [cost, amount, fee] = [sum(lots, 'cost'), amountOf(lots), sum(lots, 'fee')];
  const t = toleranceOf(lots);
  if (cost === 0) return '0';
  return near(cost, amount, t) ? '價格乘股數' : near(cost, amount + fee, t) ? '價格乘股數加手續費' : '別的';
}
/** 這一列屬於哪一種（只會是 shape.ts 列過的字）。 */
const kindOf = (row: Row): string => Object.keys(classCounts([row], 'cond'))[0]!;
/** 占金額的百分之幾，分級。 */
const ratioClass = (part: number, whole: number, steps: readonly [number, string][], rest: string) => {
  if (part === 0) return '0';
  if (whole <= 0) return '算不出來';
  const r = (part / whole) * 100;
  return steps.find(([max]) => r <= max)?.[1] ?? rest;
};
const FEE_STEPS: readonly [number, string][] = [[0.05, '0.05% 以內'], [0.15, '0.05～0.15%'], [0.3, '0.15～0.3%']];
const TAX_STEPS: readonly [number, string][] = [[0.12, '約 0.1%'], [0.2, '約 0.15%'], [0.35, '約 0.3%']];

export async function runProbe(options: ProbeOptions): Promise<ProbeOutcome> {
  const { client, today, salt, firstDay } = options;
  const nowMs = options.nowMs ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }));
  const progress = options.progress ?? (() => {});
  const began = nowMs();
  const maxMs = options.maxMs ?? PROBE_MAX_MS;
  const identifiers: Identifiers = { account: [], person: [], name: [], branch: [] };
  const fingerprint: Fingerprint = {};
  const report: ProbeReport = { accounts: { S: 0, F: 0, H: 0, other: 0 }, health: { start: '沒查', end: '沒查' }, detail: [], requests: 0, seconds: 0 };
  let lastAt = -Infinity;

  const pace = async () => {
    const wait = lastAt + PACE_MS - nowMs();
    if (wait > 0) await sleep(wait);
    if (options.signal?.aborted) throw new Stop('cancelled');
    if (!options.alive()) throw new Stop('ended');
    if (nowMs() - began > maxMs) throw new Stop('tooLong');
    lastAt = nowMs();
    report.requests++;
  };
  /** 記下錯誤（停下來的那一次也記）；該整個停的就停。 */
  const failed = (error: ClientError, tally?: KindReport): string => {
    const label = errorLabel(error);
    if (tally) bump(tally.errors, label);
    if (error.kind === 'http' && error.status === 429) throw new Stop('limited');
    if (!options.alive()) throw new Stop('ended');
    return label;
  };
  const health = async (): Promise<string> => {
    const got = await client.get('/api/v1/health');
    if (got.ok) return '正常';
    return got.error.kind === 'http' && got.error.recovering ? '在恢復（HTTP 503）' : errorLabel(got.error);
  };

  type Asked = { ok: true; rows: Row[] } | { ok: false; error: string };
  /** 送一次、記進這個帳戶這一種的結果。清單要是陣列；餘額、保證金是一個物件。 */
  const ask = async (account: AccountReport, kind: Kind, path: string, body: Record<string, unknown>, one = false): Promise<Asked> => {
    const tally = account.kinds[kind] ??= { calls: 0, ok: 0, rows: 0, errors: {} };
    await pace();
    tally.calls++;
    const got = await client.post<unknown>(`/api/v1/portfolio/${path}`, body);
    if (!got.ok) return { ok: false, error: failed(got.error, tally) };
    const rows = one ? (isRow(got.value) ? [got.value] : undefined) : Array.isArray(got.value) ? got.value.filter(isRow) : undefined;
    if (!rows) { bump(tally.errors, '看不懂回應'); return { ok: false, error: '看不懂回應' }; }
    tally.ok++;
    tally.rows += rows.length;
    return { ok: true, rows };
  };
  const addFields = (account: AccountReport, kind: Kind, rows: readonly Row[]) => { if (rows.length) account.kinds[kind]!.fields = fieldsReport(rows, expectedFields(kind, account.type)); };
  const print = (account: AccountReport, kind: Kind | 'recent', rows: readonly Row[]) => {
    fingerprint[`${account.label}.${kind}`] = { rows: rows.length, columns: columnHashes(rows, expectedFields(kind === 'recent' ? 'realized' : kind, account.type), salt) };
  };

  const codes = new Set<string>();
  /** 台股還沒賣的每一批（只在記憶體）：看哪些批賣掉過一部分。 */
  const openLots = new Map<AccountReport, Row[]>();
  const noteCodes = (account: AccountReport, rows: readonly Row[]) => { if (account.type === 'S') for (const r of rows) if (typeof r.code === 'string') codes.add(r.code); };

  const positions = async (account: AccountReport, selector: Record<string, unknown>) => {
    const got = await ask(account, 'positions', 'position_unit', { ...selector, unit: 'Share' });
    if (!got.ok) return;
    const { rows } = got;
    addFields(account, 'positions', rows);
    print(account, 'positions', rows);
    noteCodes(account, rows);
    const perCode = new Map<unknown, number>();
    for (const r of rows) perCode.set(r.code, (perCode.get(r.code) ?? 0) + 1);
    const unrealized: PositionsReport['unrealized'] = {};
    account.positions = {
      rows: rows.length, direction: classCounts(rows, 'direction'), cond: classCounts(rows, 'cond'), lots: lotSplit(rows),
      splitCodes: [...perCode.values()].filter((n) => n > 1).length, duplicates: duplicateGroups(rows, ['code', 'cond', 'direction']), unrealized,
    };
    if (!rows.length) return;
    // 明細：編號只在這一份清單裡有用，中間不查別的清單。
    const all: Row[] = [];
    const lots = { positions: rows.length, checked: 0, empty: 0, sumEqual: 0, codeMismatch: 0, pnlEqual: 0 };
    let fails = 0;
    for (const parent of rows.slice(0, MAX_POSITION_DETAILS)) {
      const detail = await ask(account, 'positionDetail', 'position_detail', { ...selector, detail_id: parent.id, unit: 'Share' });
      if (!detail.ok) { if (++fails >= KIND_FAILS) break; continue; }
      fails = 0;
      lots.checked++;
      if (!detail.rows.length) { lots.empty++; continue; }
      if (same(Math.abs(sum(detail.rows, 'quantity')), Math.abs(num(parent.quantity) ?? NaN))) lots.sumEqual++;
      if (near(sum(detail.rows, 'pnl'), num(parent.pnl) ?? NaN, 2 + detail.rows.length)) lots.pnlEqual++;
      lots.codeMismatch += detail.rows.filter((r) => r.code !== parent.code).length;
      if (account.type === 'S') for (const p of unrealizedParts(parent, detail.rows)) bump(unrealized[kindOf(parent)] ??= {}, p);
      all.push(...detail.rows);
    }
    const dateField = account.type === 'H' ? 'acquired_date' : 'date';
    if (lots.checked) { addFields(account, 'positionDetail', all); print(account, 'positionDetail', all); }
    if (account.type === 'S') openLots.set(account, all);
    account.lots = {
      ...lots, rows: all.length, date: dateReport(all, dateField, today), direction: classCounts(all, 'direction'),
      cond: classCounts(all, account.type === 'H' ? 'acquisition_type' : 'cond'),
      zeroPrice: all.filter((r) => num(r.price) === 0).length, zeroFee: all.filter((r) => num(r.fee) === 0).length,
      exDividend: all.filter((r) => (num(r.ex_dividends) ?? 0) !== 0).length,
      feeOver: account.type === 'S' ? all.filter(feeOver).length : 0,
      duplicates: { dateSeq: duplicateGroups(all, [dateField, 'code', 'dseq']), dateSeqPrice: duplicateGroups(all, [dateField, 'code', 'dseq', 'price', 'quantity']), all: duplicateGroups(all, expectedFields('positionDetail', account.type)) },
      seqAcrossDays: acrossDays(all, 'dseq', dateField),
    };
  };

  const snapshot = async (account: AccountReport, selector: Record<string, unknown>) => {
    if (account.type !== 'F') {
      const got = await ask(account, 'balance', 'account_balance', selector, true);
      if (got.ok) {
        addFields(account, 'balance', got.rows);
        print(account, 'balance', got.rows);
        const row = got.rows[0]!;
        account.balance = { errmsg: typeof row.errmsg === 'string' && row.errmsg.trim() !== '', date: readDate(row.date).form };
      }
    } else {
      const got = await ask(account, 'margin', 'margin', selector, true);
      if (got.ok) { addFields(account, 'margin', got.rows); print(account, 'margin', got.rows); }
    }
    const settled = await ask(account, 'settlements', 'settlements', selector);
    if (settled.ok) {
      addFields(account, 'settlements', settled.rows);
      print(account, 'settlements', settled.rows);
      const t: Counts = {};
      for (const r of settled.rows) bump(t, [0, 1, 2].includes(r.T as number) ? `T+${r.T as number}` : r.T === undefined ? '沒有' : '其他');
      account.settlements = { t, date: dateReport(settled.rows, account.type === 'H' ? 'settlement_date' : 'date', today) };
    }
    await positions(account, selector);
    const recent = await ask(account, 'realized', 'profit_loss', { ...selector, begin_date: dayAdd(firstDay, -RECENT_DAYS), end_date: today, unit: 'Share' });
    if (recent.ok) {
      addFields(account, 'realized', recent.rows);
      print(account, 'recent', recent.rows);
      account.recent = { rows: recent.rows.length, onFirstDay: recent.rows.filter((r) => readDate(r.date).day === firstDay).length };
    }
  };

  const realizedLots = async (account: AccountReport, selector: Record<string, unknown>, listed: readonly Row[], out: RealizedLotsReport, all: Row[], state: { fails: Map<unknown, number>; seen: Map<unknown, number> }, back: number) => {
    // 某一種連續 3 次失敗就不再看那一種，別種照看。
    const given = (r: Row) => (state.fails.get(r.cond) ?? 0) >= KIND_FAILS;
    const parents = listed.filter((r) => !given(r));
    const picked = new Set<Row>();
    if (back < OPEN_MONTHS) {
      const open = new Set((openLots.get(account) ?? []).map((r) => r.code));
      for (const r of parents) if (picked.size < OPEN_DETAILS && open.has(r.code)) picked.add(r);
    }
    // 看得最少的種類先挑，每一種看夠了就停。
    const counts = new Map(state.seen);
    for (let i = 0; i < DETAILS_PER_MONTH; i++) {
      const next = parents.filter((r) => !picked.has(r) && (counts.get(r.cond) ?? 0) < KIND_DETAILS).sort((a, b) => (counts.get(a.cond) ?? 0) - (counts.get(b.cond) ?? 0))[0];
      if (!next) break;
      picked.add(next);
      counts.set(next.cond, (counts.get(next.cond) ?? 0) + 1);
    }
    if (!picked.size && parents.length) picked.add(parents[back % parents.length]!);
    for (const parent of picked) {
      if (out.checked >= MAX_REALIZED_DETAILS) return;
      if (given(parent)) continue;
      const got = await ask(account, 'realizedDetail', 'profit_loss_detail', { ...selector, detail_id: account.type === 'H' ? parent.detail_id : parent.id, unit: 'Share' });
      if (!got.ok) { state.fails.set(parent.cond, (state.fails.get(parent.cond) ?? 0) + 1); continue; }
      state.fails.delete(parent.cond);
      state.seen.set(parent.cond, (state.seen.get(parent.cond) ?? 0) + 1);
      out.checked++;
      if (!got.rows.length) { out.empty++; continue; }
      all.push(...got.rows);
      const { rows } = got;
      if (same(Math.abs(sum(rows, 'quantity')), Math.abs(num(parent.quantity) ?? NaN))) out.sumEqual++;
      if (account.type !== 'H') out.codeMismatch += rows.filter((r) => r.code !== parent.code).length;
      const closed = readDate(parent.date).day;
      for (const r of rows) if (r.trade_type === 'DayTrade') { out.dayTradeRows++; if (closed !== undefined && readDate(r.date).day === closed) out.dayTradeSameDay++; }
      if (account.type === 'S') {
        const kind = out.byKind[rows.some((r) => r.trade_type === 'DayTrade') ? '當沖' : kindOf(parent)] ??= { checked: 0, pnl: {}, cost: {}, fee: {}, tax: {} };
        kind.checked++;
        for (const p of realizedParts(parent, rows)) bump(kind.pnl, p);
        bump(kind.cost, costClass(rows));
        bump(kind.fee, ratioClass(sum(rows, 'fee'), amountOf(rows), FEE_STEPS, '超過 0.3%'));
        bump(kind.tax, ratioClass(sum(rows, 'tax'), short(parent) ? amountOf(rows) : (num(parent.price) ?? 0) * (num(parent.quantity) ?? 0), TAX_STEPS, '超過 0.35%'));
      }
    }
  };

  /** 問題 1、2、4、5：一個月一個月往回查，每個月馬上看幾筆的明細；再用一年、三年的長期間各查一次比筆數。 */
  const history = async (account: AccountReport, selector: Record<string, unknown>) => {
    const all: Row[] = [];
    const perMonth: (number | undefined)[] = [];
    const details: Row[] = [];
    const lots: RealizedLotsReport = {
      checked: 0, empty: 0, rows: 0, sumEqual: 0, codeMismatch: 0, tradeType: {}, cond: {}, date: dateReport([], 'date', today), dayTradeSameDay: 0, dayTradeRows: 0,
      byKind: {}, duplicates: { dateSeq: 0, dateSeqPrice: 0, all: 0 },
    };
    const state = { fails: new Map<unknown, number>(), seen: new Map<unknown, number>() };
    const long: RealizedReport['long'] = { year: { ok: false, error: '沒查' }, threeYears: { ok: false, error: '沒查' } };
    let end: RealizedReport['end'] = 'unfinished';
    let firstMonth: string | undefined;
    let outOfRange = 0;
    const finish = () => {
      if (all.length) addFields(account, 'realized', all);
      noteCodes(account, all);
      account.realized = {
        months: perMonth.length, monthsWithRows: perMonth.filter((n) => n).length, rows: all.length, end, ...(firstMonth ? { firstMonth } : {}),
        date: dateReport(all, 'date', today), outOfRange, cond: classCounts(all, 'cond'), lots: lotSplit(all),
        duplicates: { dateCodeSeq: duplicateGroups(all, ['date', 'code', 'dseq']), plusPriceQuantity: duplicateGroups(all, ['date', 'code', 'dseq', 'price', 'quantity', 'cond']), all: duplicateGroups(all, expectedFields('realized', account.type).filter((f) => f !== 'id' && f !== 'detail_id')) },
        seqAcrossDays: acrossDays(all, 'dseq', 'date'), long,
      };
      if (!lots.checked) return;
      addFields(account, 'realizedDetail', details);
      const key = (r: Row) => JSON.stringify([readDate(r.date).day, r.code, r.dseq]);
      const sold = new Set(details.map(key));
      const partial = (openLots.get(account) ?? []).filter((r) => r.dseq !== undefined && r.dseq !== null && r.dseq !== '' && sold.has(key(r)));
      if (account.lots) account.lots.partial = { rows: partial.length, feeOver: partial.filter(feeOver).length };
      const dateField = account.type === 'H' ? 'acquired_date' : 'date';
      account.realizedLots = {
        ...lots, rows: details.length, tradeType: classCounts(details, 'trade_type'), cond: classCounts(details, 'cond'), date: dateReport(details, dateField, today),
        duplicates: { dateSeq: duplicateGroups(details, [dateField, 'code', 'dseq']), dateSeqPrice: duplicateGroups(details, [dateField, 'code', 'dseq', 'price', 'quantity']), all: duplicateGroups(details, expectedFields('realizedDetail', account.type)) },
      };
    };
    try {
      let empty = 0;
      let fails = 0;
      for (let back = 0; ; back++) {
        if (back >= MAX_MONTHS) { end = 'maxMonths'; break; }
        const { begin, end: until } = monthRange(today, back);
        progress(`${account.label}：已實現 ${begin.slice(0, 7)}`);
        const got = await ask(account, 'realized', 'profit_loss', { ...selector, begin_date: begin, end_date: until, unit: 'Share' });
        perMonth.push(got.ok ? got.rows.length : undefined);
        if (!got.ok) { if (++fails >= KIND_FAILS) { end = 'errors'; break; } continue; }
        fails = 0;
        if (!got.rows.length) { if (++empty >= EMPTY_MONTHS) { end = 'emptyMonths'; break; } continue; }
        empty = 0;
        firstMonth = begin.slice(0, 7);
        all.push(...got.rows);
        outOfRange += got.rows.filter((r) => { const d = readDate(r.date).day; return d !== undefined && (d < begin || d > until); }).length;
        await realizedLots(account, selector, got.rows, lots, details, state, back);
      }
      for (const [name, months] of [['year', 12], ['threeYears', 36]] as const) {
        const got = await ask(account, 'realized', 'profit_loss', { ...selector, begin_date: monthRange(today, months - 1).begin, end_date: today, unit: 'Share' });
        if (!got.ok) { long[name] = { ok: false, error: got.error }; continue; }
        const slice = perMonth.slice(0, months);
        const monthly = slice.every((n) => n !== undefined) && (slice.length === months || end === 'emptyMonths') ? slice.reduce<number>((a, n) => a + (n ?? 0), 0) : undefined;
        long[name] = { ok: true, rows: got.rows.length, ...(monthly === undefined ? {} : { monthly, same: monthly === got.rows.length }) };
      }
      if (account.type === 'H') {
        const got = await ask(account, 'dividends', 'list_dividends', { ...selector, begin_date: monthRange(today, 35).begin, end_date: today });
        if (got.ok) addFields(account, 'dividends', got.rows);
      }
    } finally { finish(); }
  };

  try {
    // 登入完行情連線可能還要一下；等不到也照查：帳務查不查得到和它分開看（docs/tasks/accounting.md 第 2 節）。
    for (let i = 0; ; i++) {
      report.health.start = await health();
      if (report.health.start === '正常' || i >= HEALTH_TRIES || options.signal?.aborted || !options.alive()) break;
      await sleep(HEALTH_WAIT_MS);
    }
    await pace();
    progress('查帳戶');
    const got = await client.get<unknown>('/api/v1/auth/accounts');
    const list = got.ok && Array.isArray(got.value) ? got.value.filter(isRow) : undefined;
    if (!list) { report.accountsError = got.ok ? '看不懂回應' : failed(got.error); return { report, fingerprint, identifiers }; }
    const selectors = new Map<AccountReport, Record<string, unknown>>();
    for (const a of list) {
      for (const [f, kind] of [['account_id', 'account'], ['person_id', 'person'], ['username', 'name'], ['broker_id', 'branch']] as const) {
        const value = a[f];
        if (typeof value === 'string' && value !== '' && !identifiers[kind].includes(value)) identifiers[kind].push(value);
      }
      const type = a.account_type === 'S' || a.account_type === 'F' || a.account_type === 'H' ? a.account_type : 'other';
      report.accounts[type]++;
      if (type === 'other') continue;
      const account: AccountReport = { label: `${type}${report.accounts[type]}`, type, signed: typeof a.signed === 'boolean' ? a.signed : null, kinds: {} };
      report.detail.push(account);
      selectors.set(account, { account_type: type, broker_id: a.broker_id, account_id: a.account_id });
    }
    const usage = await client.get<{ connections?: unknown }>('/api/v1/auth/usage');
    if (usage.ok && typeof usage.value?.connections === 'number') report.connections = usage.value.connections;
    for (const account of report.detail) { progress(`${account.label}：庫存、餘額、交割款`); await snapshot(account, selectors.get(account)!); }
    const answered = report.detail.filter((a) => Object.values(a.kinds).some((k) => k.ok > 0));
    if (report.detail.length && !answered.length) throw new Stop('failing');
    if (options.mode === 'full') {
      for (const account of answered) await history(account, selectors.get(account)!);
      if (codes.size) {
        progress('查代號在哪個市場');
        const market = new Map<string, string>();
        await pace();
        const pages = await pageContracts(client, 'STK', (row) => { if (isRow(row) && typeof row.code === 'string' && codes.has(row.code)) market.set(row.code, ['TSE', 'OTC', 'OES'].includes(row.exchange as string) ? String(row.exchange) : '其他市場'); });
        const found: Counts = {};
        for (const code of codes) bump(found, market.get(code) ?? '查不到');
        report.codes = { listOk: pages.ok, listTruncated: pages.truncated, total: codes.size, found };
      }
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    report.stopped = error.reason;
  } finally {
    report.seconds = Math.round((nowMs() - began) / 1000);
  }
  if (report.stopped !== 'cancelled' && options.alive()) report.health.end = await health();
  return { report, fingerprint, identifiers };
}
