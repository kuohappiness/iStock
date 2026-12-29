// 帳務探針（docs/tasks/accounting.md 第 0 段）用的：每一種查詢預期的欄位、把值分成幾類、比對用的雜湊。
// 這裡回出去的只有 repo 裡寫著的欄位名稱與類別、個數、日期：不認得的欄位只數個數，不認得的值寫「其他」。
// 欄位照 shioaji 1.8.1 套件裡的型別定義（_core.pyi），還沒和真的回應核對。
import { createHmac } from 'node:crypto';

export type Row = Readonly<Record<string, unknown>>;
export type AccountType = 'S' | 'F' | 'H';
export type Kind = 'balance' | 'margin' | 'positions' | 'positionDetail' | 'realized' | 'realizedDetail' | 'settlements' | 'dividends';

export const KIND_NAMES: Readonly<Record<Kind, string>> = {
  balance: '餘額', margin: '保證金', positions: '庫存', positionDetail: '庫存明細', realized: '已實現', realizedDetail: '已實現明細', settlements: '交割款', dividends: '現金股利',
};

const words = (text: string) => text.trim().split(/\s+/);
const STOCK_POSITION = words('id code direction quantity price last_price pnl yd_quantity cond margin_purchase_amount collateral short_sale_margin interest');
const EXPECTED: Readonly<Record<Kind, Partial<Record<AccountType, readonly string[]>>>> = {
  balance: { S: words('acc_balance date errmsg'), H: words('account_type currency balance buying_power') },
  margin: {
    F: words(`yesterday_balance today_balance deposit_withdrawal fee tax initial_margin maintenance_margin margin_call risk_indicator royalty_revenue_expenditure
      equity equity_amount option_openbuy_market_value option_opensell_market_value option_open_position option_settle_profitloss future_open_position
      today_future_open_position future_settle_profitloss available_margin plus_margin plus_margin_indicator security_collateral_amount
      order_margin_premium collateral_amount`),
  },
  positions: {
    S: STOCK_POSITION, F: words('id code direction quantity price last_price pnl'),
    H: words('id account_type code direction quantity price cost_basis market_price market_value pnl pnl_pct currency base_currency'),
  },
  positionDetail: {
    S: words('date code quantity price last_price dseq direction pnl currency fee cond ex_dividends interest margintrading_amt collateral'),
    F: words('date code quantity price last_price dseq direction pnl currency fee entry_quantity'),
    H: words('account_type code quantity original_quantity acquired_date acquisition_type price cost market_price pnl settlement_currency currency base_currency'),
  },
  realized: {
    S: words('id code quantity pnl date dseq price pr_ratio pnl_pct cond seqno'), F: words('id code quantity pnl date entry_price cover_price tax fee direction'),
    H: words('account_type detail_id code direction date quantity price cost pnl pnl_pct currency base_currency'),
  },
  realizedDetail: {
    S: words(`date code quantity dseq fee tax currency price cost rep_margintrading_amt rep_collateral rep_margin shortselling_fee ex_dividend_amt interest
      trade_type cond`),
    F: words('date code quantity dseq fee tax currency direction entry_date entry_quantity entry_seqno entry_price cover_price pnl'),
    H: words('account_type acquired_date quantity price cost fee tax other_fees currency base_currency'),
  },
  settlements: { S: words('date amount T'), F: words('date amount T'), H: words('account_type trade_date settlement_date net_amount currency') },
  dividends: { H: words('account_type code pay_date record_date quantity gross_amount withholding_tax net_amount currency base_currency settlement_currency') },
};
export const expectedFields = (kind: Kind, type: AccountType): readonly string[] => EXPECTED[kind][type] ?? [];

/** 欄位齊不齊：少了哪幾個（只會是上面寫著的名稱）、多了幾個（名稱不回）、每個認得的欄位是什麼型別。 */
export interface Fields { missing: string[]; extra: number; types: Record<string, string> }
export function fieldsReport(rows: readonly Row[], expected: readonly string[]): Fields {
  const known = new Set(expected);
  const extra = new Set<string>();
  const types = new Map<string, Set<string>>();
  for (const row of rows) for (const [name, value] of Object.entries(row)) {
    if (!known.has(name)) { extra.add(name); continue; }
    if (!types.has(name)) types.set(name, new Set());
    types.get(name)!.add(value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
  }
  return {
    missing: expected.filter((name) => !types.has(name)), extra: extra.size,
    types: Object.fromEntries(expected.filter((n) => types.has(n)).map((n) => [n, [...types.get(n)!].sort().join('|')])),
  };
}

/** 這幾個欄位一定要是文字；書號、幣別這類只看有沒有。其他的都要是數字（或寫成文字的數字）。 */
const TEXT: ReadonlySet<string> = new Set(words('code direction cond date acquired_date entry_date trade_date settlement_date pay_date record_date'));
const ANY: ReadonlySet<string> = new Set(words('id detail_id errmsg dseq seqno entry_seqno trade_type acquisition_type account_type currency base_currency settlement_currency'));
/** 收集時存之前的核對：哪幾個該有的欄位，有的列沒有、或型別不對（空的、null 不算不對）。回的只會是上面寫著的名稱。 */
export function wrongFields(rows: readonly Row[], expected: readonly string[]): string[] {
  const right = (name: string, value: unknown) => value === null || value === '' || ANY.has(name) || (TEXT.has(name) ? typeof value === 'string' : num(value) !== undefined);
  return expected.filter((name) => rows.some((row) => !Object.hasOwn(row, name) || !right(name, row[name])));
}

/** 數字或寫成文字的數字；其他的是 undefined。 */
export function num(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\s*[-+]?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

export type DateForm = 'day' | 'compact' | 'withTime' | 'empty' | 'other';
/** 日期欄位的寫法，與換成的 YYYY-MM-DD（真的有那一天才給）。 */
export function readDate(value: unknown): { form: DateForm; day?: string } {
  if (value === undefined || value === null || value === '') return { form: 'empty' };
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const m = /^(\d{4})-?(\d{2})-?(\d{2})(?:([ T])\d{1,2}:?\d{2}.*)?$/.exec(text);
  if (!m) return { form: 'other' };
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== day) return { form: 'other' };
  return { form: m[4] ? 'withTime' : text.includes('-') ? 'day' : 'compact', day };
}

/** 數一數：鍵只能是我們自己定的字。 */
export type Counts = Record<string, number>;
export const bump = (counts: Counts, key: string, by = 1): void => { counts[key] = (counts[key] ?? 0) + by; };

/** 列舉的值屬於哪一類：認得的回原樣，不認得的寫「其他」，沒有這一欄寫「沒有」。 */
const ENUMS = {
  direction: ['Buy', 'Sell'],
  cond: ['Cash', 'Netting', 'MarginTrading', 'ShortSelling', 'SBLShort', 'SBLShortPriceExempt', 'Emerging'],
  trade_type: ['Common', 'DayTrade'],
  acquisition_type: ['Trade', 'NonTrade'],
} as const;
export function classCounts(rows: readonly Row[], field: keyof typeof ENUMS): Counts {
  const out: Counts = {};
  for (const row of rows) {
    const v = row[field];
    bump(out, v === undefined ? '沒有' : v === null || v === '' ? '空的' : (ENUMS[field] as readonly unknown[]).includes(v) ? String(v) : '其他');
  }
  return out;
}

/** 幾個欄位合起來重複了幾組。 */
export function duplicateGroups(rows: readonly Row[], fields: readonly string[]): number {
  const seen = new Map<string, number>();
  for (const row of rows) { const key = JSON.stringify(fields.map((f) => row[f] ?? null)); seen.set(key, (seen.get(key) ?? 0) + 1); }
  return [...seen.values()].filter((n) => n > 1).length;
}

/** 同一個值（例如委託書號）出現在兩天以上的有幾個。 */
export function acrossDays(rows: readonly Row[], field: string, dateField: string): number {
  const days = new Map<string, Set<string>>();
  for (const row of rows) {
    const value = row[field];
    const day = readDate(row[dateField]).day;
    if (value === undefined || value === null || value === '' || day === undefined) continue;
    const key = String(value);
    if (!days.has(key)) days.set(key, new Set());
    days.get(key)!.add(day);
  }
  return [...days.values()].filter((d) => d.size > 1).length;
}

/** 每個認得的欄位一個雜湊（加了隨機的鹽；鹽不能和雜湊放在一起：餘額、股數的範圍小，有鹽就能一個個試出原本的值）：三次之間比得出是哪個欄位變了。列的順序不影響，暫時的編號不比。 */
export function columnHashes(rows: readonly Row[], expected: readonly string[], salt: string): Record<string, string> {
  const fields = expected.filter((f) => f !== 'id' && f !== 'detail_id');
  const text = (row: Row, f: string) => JSON.stringify(row[f] ?? null);
  // 先照不太會變的欄位排，價格跳動才不會讓每一欄看起來都變了。
  const order = [...fields].sort((a, b) => Number(/price|pnl|value/.test(a)) - Number(/price|pnl|value/.test(b)));
  const sorted = [...rows].map((row) => ({ row, key: order.map((f) => text(row, f)).join('\u0001') })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return Object.fromEntries(fields.map((f) => [f, createHmac('sha256', salt).update(sorted.map(({ row }) => text(row, f)).join('\u0001')).digest('hex').slice(0, 16)]));
}
