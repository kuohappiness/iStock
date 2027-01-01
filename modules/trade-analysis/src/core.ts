// 交易分析寫什麼字、選哪一段期間、圖要的數列：不碰 DOM，Node 的測試直接用。
import { amountText, contrast, MASKED, overlay } from '@istock/sdk';
import type { AnalysisQueries, AnalysisReport, AnalysisState, Figure, InstrumentId, PrivacyAccess, Reason, Rgba, Selection, Why } from '@istock/sdk';

// ---- 數字寫成字 ----

const signed = (n: number, text: string): string => (/[1-9]/.test(text) ? (n < 0 ? '-' : '+') : '') + text;
/** 0.123 → +12.3%；四捨五入到 0 的不寫正負。 */
export const pct = (n: number, digits = 1): string => signed(n, `${Math.abs(n * 100).toFixed(digits)}%`);
/** 0.123 → 12%：佔幾成這類沒有正負的。 */
export const share = (n: number, digits = 0): string => `${(n * 100).toFixed(digits)}%`;
/** 沒有單位的數字；四捨五入到 0 的不寫 -0.00。 */
export const plain = (n: number, digits = 2): string => { const t = n.toFixed(digits); return /[1-9]/.test(t) ? t : t.replace('-', ''); };
export const toneOf = (n: number | null): 'up' | 'down' | 'flat' => (n === null || Math.abs(n) < 1e-9 ? 'flat' : n > 0 ? 'up' : 'down');

/** 2026-03-05 → 3/5、2026/3/5。 */
export const shortDay = (day: string): string => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
export const longDay = (day: string): string => `${day.slice(0, 4)}/${shortDay(day)}`;

/** 金額一律經過 SDK 的 amountText：遮住時都是圓點，座標軸與提示也是。 */
export interface Words {
  masked(): boolean;
  gain(n: number): string;
  money(n: number): string;
  quantity(n: number): string;
  /** 每股的價格（元）。 */
  price(n: number): string;
  /** 萬元，一位小數：每月損益的格子用。 */
  wan(n: number): string;
}
export function wordsOf(privacy: Pick<PrivacyAccess, 'masked'>): Words {
  const text = amountText(privacy);
  return {
    masked: () => privacy.masked(), gain: text.gain, money: text.money, quantity: text.quantity,
    price: (n) => text.price(Math.round(n * 100), 2),
    wan: (n) => (privacy.masked() ? MASKED : signed(n, Math.abs(n / 10_000).toFixed(1))),
  };
}

/** 每月的格子用哪一種單位：大的寫萬元，金額小的寫元（不然整片都是 0.0）。 */
export const moneyUnit = (words: Words, max: number): { name: string; text(n: number): string } => (max >= 100_000 ? { name: '萬元', text: (n) => words.wan(n) } : { name: '元', text: (n) => words.gain(n) });

/** 沒有答案的數字寫什麼：不寫 0，下面那一行說為什麼。 */
export const NO_VALUE: Readonly<Record<Why, { text: string; note: string }>> = {
  few: { text: '樣本不夠', note: '' }, none: { text: '—', note: '這段期間沒有' }, noLoss: { text: '—', note: '沒有賠過的' }, noWin: { text: '—', note: '沒有賺過的' },
  flat: { text: '—', note: '每天都一樣，算不出來' }, noIndex: { text: '—', note: '這段期間還沒有大盤的資料' }, noAnswer: { text: '—', note: '算不出答案' },
};
/** few 是哪一種不夠：段數，或交易日。 */
export const FEW = { episodes: '滿 10 段才算', days: '滿 60 個交易日才算' } as const;

export interface Shown { text: string; note: string; missing: boolean }
export function shown(f: Figure, text: (n: number) => string, note = '', few: keyof typeof FEW = 'days'): Shown {
  if (f.value !== null) return { text: text(f.value), note, missing: false };
  const why = NO_VALUE[f.why];
  return { text: why.text, note: f.why === 'few' ? FEW[few] : why.note, missing: true };
}
type Curve = Pick<AnalysisReport['report']['curve'], 'days' | 'market'>;
/** 有沒有大盤的線。 */
export const hasMarket = (curve: Curve): boolean => curve.market.some((v) => v !== null);
/** 和大盤比的數字：線有、只是最後幾天的指數還沒有的，寫大盤到哪一天，不寫成沒有資料。 */
export function against(f: Figure, curve: Curve, text: (n: number) => string, note = ''): Shown {
  const out = shown(f, text, note);
  const late = marketLate(curve);
  return f.value === null && f.why === 'noIndex' && late ? { ...out, note: `大盤只到 ${late}，先不比` } : out;
}
/** 大盤的線比這段期間早結束時，到哪一天；不同年的把年份寫出來。 */
export function marketLate({ days, market }: Curve): string | undefined {
  const last = days[market.findLastIndex((v) => v !== null)];
  const end = days.at(-1);
  return last === undefined || last === end ? undefined : last.slice(0, 4) === end!.slice(0, 4) ? shortDay(last) : longDay(last);
}

/**
 * 長期持有好幾檔合起來的含息總報酬：損益的合計 ÷ 每一檔投入最多時的合計，會落在各檔的中間。
 * 投入最多時的成本由那一檔的損益 ÷ 報酬率換回來；報酬率太接近 0 換不準，用現在的成本，所以最後再夾回各檔的中間。有一檔算不出來就整個不寫。
 */
export function longTotal(rows: AnalysisReport['report']['longTerm']): Figure {
  if (!rows.length) return { value: null, why: 'none' };
  if (rows.length === 1) return rows[0]!.rate;
  let [pnl, most] = [0, 0];
  for (const r of rows) {
    if (r.rate.value === null) return { value: null, why: 'noAnswer' };
    pnl += r.pnl;
    most += Math.abs(r.rate.value) < 1e-5 ? r.cost : r.pnl / r.rate.value;
  }
  const rates = rows.map((r) => r.rate.value!);
  return most > 0 ? { value: Math.min(Math.max(...rates), Math.max(Math.min(...rates), pnl / most)) } : { value: null, why: 'none' };
}

// ---- 期間 ----

/** 'all'，或西元年。 */
export type Period = string;
export function periodsOf(state: Pick<AnalysisState, 'since' | 'through'>): Period[] {
  if (state.since === null || state.through === null) return [];
  const [first, last] = [Number(state.since.slice(0, 4)), Number(state.through.slice(0, 4))];
  return [...Array.from({ length: last - first + 1 }, (_, i) => String(last - i)), 'all'];
}
export const periodText = (p: Period): string => (p === 'all' ? '全部期間' : `${p} 年`);
export const askOf = (p: Period, selection: Selection): AnalysisQueries['report']['ask'] => (p === 'all' ? { selection } : { from: `${p}-01-01`, to: `${p}-12-31`, selection });
export function monthAsk(month: string, selection: Selection): AnalysisQueries['report']['ask'] {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return { from: `${month}-01`, to: `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`, selection };
}
/** 拿來比的前一年；沒有的是 undefined。 */
export const before = (p: Period, periods: readonly Period[]): Period | undefined => periods.find((x) => x !== 'all' && x === String(Number(p) - 1));

// ---- 每月 ----

export interface YearRow { year: string; months: ({ month: string; pnl: number; rate: number | null; market: number | null } | null)[]; pnl: number; rate: number | null }
/** 年 × 月，新的在上面；沒有資料的月份是 null。全年的報酬率是每個月乘起來。 */
export function yearRows(months: AnalysisReport['report']['months']): YearRow[] {
  const rows = new Map<string, YearRow>();
  for (const m of months) {
    const year = m.month.slice(0, 4);
    const row = rows.get(year) ?? { year, months: Array<null>(12).fill(null), pnl: 0, rate: null };
    row.months[Number(m.month.slice(5, 7)) - 1] = { month: m.month, pnl: m.pnl, rate: m.rate.value, market: m.market.value };
    row.pnl += m.pnl;
    if (m.rate.value !== null) row.rate = (1 + (row.rate ?? 0)) * (1 + m.rate.value) - 1;
    rows.set(year, row);
  }
  return [...rows.values()].sort((a, b) => (a.year < b.year ? 1 : -1));
}

// ---- 曲線 ----

/** 累計報酬率（0 起）換回每天的；開頭的 null 照留。 */
export function dailyOf(cumulative: readonly (number | null)[]): (number | null)[] {
  let level = 1;
  return cumulative.map((c) => { if (c === null) return null; const r = (1 + c) / level - 1; level = 1 + c; return r; });
}
/** 每一天比之前的最高點低多少（0 或負的）；起點也算高點。大盤的用這個算，自己的伺服器給。 */
export function fallsOf(cumulative: readonly (number | null)[]): (number | null)[] {
  let peak = 1;
  return cumulative.map((c) => { if (c === null) return null; peak = Math.max(peak, 1 + c); return (1 + c) / peak - 1; });
}
/** 往回看 60 個交易日的年化波動率；不滿 60 天的是 null。和 packages/trade-analysis 的一樣（tests 拿它的結果比）。 */
export function rollingOf(daily: readonly (number | null)[], window = 60): (number | null)[] {
  return daily.map((_, i) => {
    const part = daily.slice(Math.max(0, i - window + 1), i + 1);
    if (part.length < window || part.some((v) => v === null)) return null;
    const mean = part.reduce<number>((n, v) => n + v!, 0) / window;
    return Math.sqrt(part.reduce<number>((n, v) => n + (v! - mean) ** 2, 0) / (window - 1) * 245);
  });
}
/** 接上前一年再往回看，今年一開始就有數字。 */
export function rollingAcross(previous: readonly (number | null)[], current: readonly (number | null)[]): (number | null)[] {
  return rollingOf([...dailyOf(previous), ...dailyOf(current)]).slice(previous.length);
}
export const lowest = (values: readonly (number | null)[]): number => values.reduce<number>((n, v) => Math.min(n, v ?? 0), 0);

/** 座標軸的刻度：1、2、2.5、5 的倍數，大約 count 格。 */
export function ticks(low: number, high: number, count = 5): number[] {
  if (!(high > low)) return [low];
  const raw = (high - low) / count;
  const base = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * base).find((s) => s >= raw * 0.999)!;
  const out: number[] = [];
  for (let i = Math.ceil(low / step - 1e-9); i * step <= high + step * 1e-9; i++) out.push(Number((i * step).toPrecision(12)));
  return out;
}
/** 時間軸寫哪幾天：一年多以內寫每個月，三年內寫每一季，再長寫每一年；第一格不是從月初開始的不寫。 */
export function timeTicks(days: readonly string[]): { at: number; text: string }[] {
  const starts = days.flatMap((d, i) => (i > 0 ? d.slice(0, 7) !== days[i - 1]!.slice(0, 7) : Number(d.slice(8)) <= 7) ? [{ at: i, year: d.slice(0, 4), month: Number(d.slice(5, 7)) }] : []);
  if (starts.length <= 14) return starts.map((s) => ({ at: s.at, text: `${s.month}月` }));
  if (starts.length <= 38) return starts.filter((s) => s.month % 3 === 1).map((s) => ({ at: s.at, text: s.month === 1 ? s.year : `${s.month}月` }));
  return starts.filter((s) => s.month === 1).map((s) => ({ at: s.at, text: s.year }));
}
/** 兩條線都有值的日子，照誰在上面切成一段一段；換邊的那一天兩段都算，填色才不會有縫。 */
export function bands([a, b]: readonly [readonly (number | null)[], readonly (number | null)[]]): { from: number; to: number; up: boolean }[] {
  const out: { from: number; to: number; up: boolean }[] = [];
  a.forEach((v, i) => {
    const w = b[i] ?? null;
    if (v === null || w === null) return;
    const last = out.at(-1);
    const up = v >= w;
    if (last?.to === i - 1 && last.up === up) last.to = i;
    else { if (last?.to === i - 1) last.to = i; out.push({ from: i, to: i, up }); }
  });
  return out;
}
/** 右邊的字會疊在一起時往上下推開；回傳每一個的位置，順序照給的。 */
export function spread(at: readonly number[], gap: number, high = Infinity): number[] {
  const order = at.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  for (let k = 1; k < order.length; k++) order[k]!.y = Math.max(order[k]!.y, order[k - 1]!.y + gap);
  const over = Math.max(0, (order.at(-1)?.y ?? 0) - high);
  if (over) for (let k = order.length - 1, limit = high; k >= 0; k--) { order[k]!.y = Math.min(order[k]!.y, limit); limit = order[k]!.y - gap; }
  const out = Array<number>(at.length);
  for (const o of order) out[o.i] = o.y;
  return out;
}

// ---- 深淺代表幅度的格子 ----

/** 0～1 的幅度換成底色要多濃（%）。 */
export const strength = (size: number): number => Math.round((0.18 + 0.72 * Math.min(1, Math.max(0, size))) * 100);
/** 格子上的字用兩個候選裡對比大的那一個（主題的強調文字與底色，就是一黑一白）；回傳第幾個與對比。 */
export function inkOn(tone: Rgba, back: Rgba, percent: number, inks: readonly [Rgba, Rgba]): { index: 0 | 1; ratio: number } {
  const cell = overlay([tone[0], tone[1], tone[2], percent / 100], back);
  const [a, b] = [contrast(inks[0], cell), contrast(inks[1], cell)];
  return a >= b ? { index: 0, ratio: a } : { index: 1, ratio: b };
}

// ---- 交易明細 ----

export const REASONS: Readonly<Record<Reason, string>> = {
  lotsMissing: '券商的明細不齊', holdingLots: '還抱著，買進的明細還對不上', closeCost: '平倉的費用對不起來', noMarket: '找不到那天是哪個市場', noPrice: '沒有收盤價', badDay: '日期對不上交易日', feeMissing: '不知道買進的手續費', dividendUnknown: '有除權息、金額拿不到',
  dividendInPnl: '不知道券商的損益含多少股利', shortDividend: '融券遇到除權息', rightsIssue: '現金增資，股數待確認', ratioUnknown: '減資或分割的比例拿不到', priceFar: '價格和當天的行情差太多', priceBasis: '分不出是分割前還是分割後的價格', stockDividend: '配股的股數對不上', eventUnknown: '除權息或分割還沒查齊，或股數對不上',
};
/** 每一種之後會不會好：三種開頭（會自己好、可能會自己好、不會自己好），後面寫為什麼。加新的原因時兩張表都要寫。 */
export const LATER: Readonly<Record<Reason, string>> = {
  lotsMissing: '可能會自己好：這幾筆是哪一天、用多少錢買的還沒拿齊，之後會再查，查到了會自己重算；券商一直給不出來的不會好。',
  holdingLots: '可能會自己好：券商給的買進明細和庫存的股數對不上，之後給齊了就會照平常算。',
  closeCost: '不會自己好：券商給的數字不齊，或倒推出來的手續費和稅不合理。',
  noMarket: '不會自己好：不在上市、上櫃、下市的名單上（多半是興櫃），或是下市以後才賣的，沒有收盤價可以用。',
  noPrice: '可能會自己好：沒有每天的收盤價，就排不出每天賺賠多少；之後補得到的會自己重算。',
  badDay: '可能會自己好：買賣的日子對不上股市有開的日子，或庫存還沒更新；資料補上會自己重算，日子本來就不對的不會好。',
  feeMissing: '不會自己好：券商沒有給買進的手續費（融券是賣出的手續費或稅）。',
  dividendUnknown: '可能會自己好：抱著的時候除過權息，每股多少還沒拿到，之後拿到了會自己重算。',
  dividendInPnl: '可能會自己好：券商沒有說這幾筆的損益含不含股利，以後有別筆看得出來時會自己重算。',
  shortDividend: '不會自己好：融券遇到除權息要補給對方多少，程式還不會算。',
  rightsIssue: '不會自己好：抱著的時候公司辦現金增資，不知道有沒有認購，程式還不會算。',
  ratioUnknown: '可能會自己好：公司減資或分割，每股換成幾股還沒拿到，之後拿到了會自己重算。',
  priceFar: '不會自己好：券商給的價格和當天的行情差兩倍以上，不敢照算。',
  priceBasis: '可能會自己好：看不出券商給的是減資、分割以前還是以後的價格；買進那天的行情補到了，就有機會看得出來。',
  stockDividend: '可能會自己好：配股的股數對不上，或很久還沒看到配股進帳戶；缺的資料補齊了會自己重算，不然不會好。',
  eventUnknown: '可能會自己好：這段時間有沒有除權息、減資或分割還沒查齊，查齊了會自己重算。',
};
/** 展開之後先寫每一種原因各幾筆、之後會不會好；多的在前面，下面的表也照這個順序。 */
export function coarseReasons(items: readonly { reason: Reason }[]): { reason: Reason; count: number }[] {
  return [...Map.groupBy(items, (x) => x.reason)].map(([reason, list]) => ({ reason, count: list.length })).sort((a, b) => b.count - a.count);
}
/** 一段一列。key 不看 id（重算過 id 會換）：展開著的那一段，新的一份回來還找得到。 */
export interface TradeRow {
  id: number;
  key: string;
  account: string;
  instrument: InstrumentId;
  open: string | null;
  close: string | null;
  days: number | null;
  invested: number | null;
  costs: number | null;
  pnl: number | null;
  rate: number | null;
  mfe: number | null;
  mae: number | null;
  /** 股名後面的小字：長期、當沖、融券、零頭。 */
  tags: string[];
  reason: Reason | null;
}
const calendarDays = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
export function tradeRows(a: AnalysisReport): TradeRow[] {
  const seen = new Map<string, number>();
  const keyOf = (x: { account: string; instrument: string; open: string | null; dayTrade: boolean }): string => {
    const key = [x.account, x.instrument, x.open, x.dayTrade ? 'day' : ''].join('|');
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return n ? `${key}|${n}` : key;
  };
  const tags = (x: { dayTrade: boolean; direction: string; dust?: boolean; mark?: string }): string[] =>
    [...(x.mark === 'long' ? ['長期'] : []), ...(x.dayTrade ? ['當沖'] : []), ...(x.direction === 'short' ? ['先賣後買'] : []), ...(x.dust ? ['零頭'] : [])];
  return [
    ...a.report.episodes.list.map((e): TradeRow => ({
      id: e.id, key: keyOf(e), account: e.account, instrument: e.instrument as InstrumentId, open: e.open, close: e.close, days: e.calendarDays, invested: e.invested, costs: e.costs, pnl: e.pnl, rate: e.rate,
      mfe: e.invested > 0 ? e.mfe / e.invested : null, mae: e.invested > 0 ? e.mae / e.invested : null, tags: tags(e), reason: null,
    })),
    ...a.spans.map((e): TradeRow => {
      const to = e.close ?? a.report.to;
      return { id: e.id, key: keyOf(e), account: e.account, instrument: e.instrument, open: e.open, close: e.close, days: e.open !== null && to !== null ? calendarDays(e.open, to) : null, invested: null, costs: null, pnl: e.pnl, rate: e.rate, mfe: null, mae: null, tags: tags(e), reason: e.reason };
    }),
  ];
}
/** 股利後面寫的：全部都改成實收才寫「實收」。 */
export const dividendWord = (a: AnalysisReport): '估算' | '實收' => (a.report.dividends.length > 0 && a.report.dividends.every((d) => d.received) ? '實收' : '估算');
export type TradeSort = 'name' | 'open' | 'close' | 'days' | 'invested' | 'costs' | 'pnl' | 'rate';
/** 排序：沒有數字的一律在最後；還抱著的（close 是 null）當成最近。 */
export function sortTrades(rows: readonly TradeRow[], by: TradeSort, ascending: boolean, name: (id: string) => string): TradeRow[] {
  const of = (r: TradeRow): string | number | null => (by === 'name' ? name(r.instrument) : by === 'close' ? r.close ?? '9999' : r[by]);
  const sign = ascending ? 1 : -1;
  return [...rows].sort((a, b) => {
    const [x, y] = [of(a), of(b)];
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    const order = typeof x === 'string' && typeof y === 'string' ? (by === 'name' ? x.localeCompare(y, 'zh-Hant') : x < y ? -1 : x > y ? 1 : 0) : (x as number) - (y as number);
    return order * sign || a.id - b.id;
  });
}
export const filterTrades = (rows: readonly TradeRow[], filter: 'all' | 'win' | 'loss' | 'open'): TradeRow[] =>
  rows.filter((r) => filter === 'all' || (filter === 'open' ? r.close === null : r.close !== null && r.pnl !== null && (filter === 'win' ? r.pnl > 0 : r.pnl < 0)));

/** 還抱著、買進的明細對不上的那幾檔（融券不算持股）：股數、市值、佔比都不含它們。 */
export const unlisted = (a: AnalysisReport): ReadonlySet<string> => new Set(a.report.totals.coarse.items.filter((x) => x.reason === 'holdingLots' && x.direction === 'long').map((x) => x.instrument));
/** 接在持股的數字後面；沒有就不寫。 */
export const besides = (a: AnalysisReport): string => { const n = unlisted(a).size; return n ? `不含明細對不上的 ${n} 檔` : ''; };

/** 總損益下面要寫出來的：有沒有算不進去、對不起來的。空的是一切正常。 */
export interface Notice { id: string; text: string; warn: boolean }
export function notices(a: AnalysisReport, state: Pick<AnalysisState, 'feePlans' | 'problem'>, money: (n: number) => string): Notice[] {
  const { totals: t, costs, episodes } = a.report;
  const out: Notice[] = [];
  const say = (id: string, text: string, warn = true) => { out.push({ id, text, warn }); };
  if (state.problem) say('problem', state.problem === 'database' ? '帳務資料庫打不開，看到的是上一次算好的' : '上一次沒有重算成功，看到的是再上一次的');
  if (state.feePlans.length) say('fees', '照你填的手續費折扣算，和券商 App 的損益會不一樣', false);
  if (t.coarse.items.length) say('coarse', `${t.coarse.items.length} 筆沒算進曲線與報酬率${t.coarse.unknown ? `，其中 ${t.coarse.unknown} 筆還不知道賺賠，總損益也不含` : ''}`);
  if (a.report.selection === 'trade' && episodes.incomplete > 0) say('incomplete', `${episodes.incomplete} 段的明細不齊，沒算進勝率、盈虧比與獲利因子`);
  if (!t.check.ok) say('difference', `每天的損益加起來，和總損益差 ${money(Math.abs(t.check.difference))} 元，對不起來`);
  if (costs.unsplit > 0) {
    // 分不出手續費就算不出折讓：有填折扣的，賣出那邊的折讓沒有加回，也可能是折扣填錯才分不出來
    const plans = state.feePlans.length > 0;
    say('unsplit', `有 ${money(costs.unsplit)} 元的費用分不出是手續費還是稅，照券商的合計扣${plans ? '，這幾筆賣出的折讓沒有加回；折扣填得不對也會這樣，可以檢查一下' : '，總損益已經扣掉'}`, plans);
  }
  if (a.checks.quantity.length) say('quantity', `${new Set(a.checks.quantity.map((q) => q.instrument)).size} 檔算出來的股數和券商的不一樣`);
  if (a.checks.jumps.length) say('jumps', `${new Set(a.checks.jumps.map((j) => j.instrument)).size} 檔有一天的漲跌大得不合理，可能少了除權或分割的資料`);
  if (a.checks.unmatchedReceived.length) say('received', `${a.checks.unmatchedReceived.length} 筆你填的實收股利沒有照算：對不到除息日，或那一檔有明細對不上的`);
  if (a.omitted > 0) say('omitted', `段數太多，明細少列了 ${a.omitted} 段比較早的；合計照全部的算`);
  return out;
}
