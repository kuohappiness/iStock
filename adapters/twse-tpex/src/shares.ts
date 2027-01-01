// 每股配多少、換幾股的官方報表（docs/tasks/trade-analysis.md 第 1 段；欄位見 docs/references/twse-tpex/README.md〈股利與報酬指數〉）。
// - 一次一整張表。明細頁一次一檔：表上每一筆要看明細的都問，不看使用者持有什麼。
// - 欄位照名稱找，不照位置（櫃買早年多一欄）；少一欄、有一列的日期或代號看不懂，整批不收（FormatError）。
// - 數字照官方的字存成文字（去掉千分位與尾巴的 0），不經過浮點數。「有這回事、數字拿不到」是 null，「沒有這回事」是不寫。
// - 換發率不用參考價去猜（參考價裡混了退還的現金）；只有變更面額與 ETF 分割、反分割沒有現金，才從兩個價格推，推不出唯一的整數倍就是 null。
import type { Site } from './client.ts';
import type { Notice } from './notices.ts';
import type { Report, Venue } from './parse.ts';
import { FormatError, parseDate, REPORTS, requestFor, tableOf } from './parse.ts';

/** 一檔一天的公司行動裡，某一張表寫的那一份。 */
export interface ShareBody {
  /** 每股現金股利（元）。 */
  cash?: string | null;
  /** 每股配幾股。 */
  stock?: string | null;
  /** 有現金增資。 */
  rights?: true;
  /** 現金增資的認購價（元），和每 1 股最多認幾股（原股東照持股認的那一份）。只有除權息的結果有寫；null 是官方沒寫或寫 0，沒有這一格的是以前存的、或那次找不到欄位，要再問。 */
  rightsPrice?: string | null;
  rightsRatio?: string | null;
  /** 之前的 1 股變成幾股。 */
  ratio?: string | null;
  /** 每股（之前的）退還的現金（元）。 */
  refund?: string | null;
  /** 權值＋息值。改了就要重問明細。 */
  total?: string;
  /** 減資、櫃買的變更面額：停止買賣前的收盤價、恢復買賣的參考價。驗算用，改了也要重問明細。 */
  prev?: string;
  ref?: string;
  /** 數字在明細頁：「代號,日期」。 */
  detail?: string;
}
export interface ShareRow { code: string; day: string; body: ShareBody }

export interface ShareRequest { url: string; form?: Record<string, string> }
/** 官方結果：照日期區間問。 */
export interface ShareTable {
  id: string;
  venue: Venue;
  /** 網站從哪天起真的有資料；更早的問了是空的，不是沒有配息。 */
  earliest: string;
  request(from: string, to: string): ShareRequest;
  parse(body: unknown): ShareRow[];
  detail?: { request(key: string): ShareRequest; parse(body: unknown): ShareBody | undefined };
}
/** 還沒除權息的預告：一次全部。 */
export interface ForecastTable { id: string; venue: Venue; site: Site; url: string; parse(body: unknown): ShareRow[] }

/** 官方寫的數字：去掉千分位與尾巴的 0。不是數字回 undefined。 */
function decimal(text: unknown): string | undefined {
  if (typeof text !== 'string' && typeof text !== 'number') return undefined;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(text).replaceAll(',', '').trim());
  if (!m) return undefined;
  const frac = (m[2] ?? '').replace(/0+$/, '');
  return `${m[1]!.replace(/^0+(?=\d)/, '')}${frac ? `.${frac}` : ''}`;
}
/** 開頭的數字：「1.5 元／股」。 */
const leading = (text: unknown) => decimal(/^\s*([\d,]+(?:\.\d+)?)/.exec(String(text ?? ''))?.[1]);
const positive = (d: string | undefined): d is string => d !== undefined && d !== '0';
/** 每千股換成每股。 */
function perShare(perThousand: string): string {
  const [int, frac = ''] = perThousand.split('.') as [string, string?];
  const digits = int.padStart(4, '0');
  return decimal(`${digits.slice(0, -3)}.${digits.slice(-3)}${frac}`)!;
}

/** optional：沒有這一欄時不算改版，拿到的是空的。 */
type Cell = (label: RegExp, optional?: boolean) => unknown;
const finder = (id: string, fields: readonly unknown[] | undefined) => {
  if (!fields) throw new FormatError(`${id}：沒有欄位名稱`);
  const names = fields.map((f) => String(f).replaceAll(/\s+/g, ''));
  return (label: RegExp, optional = false): number => {
    const at = names.findIndex((n) => label.test(n));
    if (at < 0 && !optional) throw new FormatError(`${id}：找不到欄位 ${label.source}`);
    return at;
  };
};
const keyOf = (id: string, day: unknown, code: unknown): { day: string; code: string } => {
  const parsed = parseDate(day);
  const text = typeof code === 'string' ? code.trim() : '';
  if (!parsed || !/^[0-9A-Z]{4,6}$/.test(text)) throw new FormatError(`${id}：日期或代號看不懂`);
  return { day: parsed, code: text };
};

/** 一張表換成一列一列；每一列給「照欄位名稱拿」。 */
function rowsOf(report: Report, body: unknown, read: (cell: Cell) => ShareBody): ShareRow[] {
  const { rows, fields } = tableOf(report, body);
  if (!rows.length) return [];
  const find = finder(report.id, fields);
  return rows.map((row) => {
    const cell: Cell = (label, optional) => row[find(label, optional)];
    return { ...keyOf(report.id, row[0], row[1]), body: read(cell) };
  });
}

/** 〈詳細資料〉那一段 HTML 裡某一項的字。 */
const inHtml = (html: unknown, label: string) => new RegExp(`<th>${label}:</th><td>([^<]*)`).exec(String(html ?? ''))?.[1]?.replaceAll('&nbsp', ' ').trim();

/** 算出來的價格寫成參考價是不是這個數字：證交所捨去到分，櫃買四捨五入（2026-12-30 用真的回應對過除息）。 */
export function matchesReference(venue: Venue, exact: number, reference: number): boolean {
  const over = exact - reference;
  return over > -0.0051 && over < (venue === 'TWSE' ? 0.0101 : 0.0051);
}
/** 沒有現金的分割、反分割：兩個價格只差一個整數倍，才認。 */
function wholeRatio(venue: Venue, prevText: unknown, refText: unknown): string | null {
  const [prev, ref] = [Number(decimal(prevText)), Number(decimal(refText))];
  if (!(prev > 0) || !(ref > 0)) return null;
  const fits: string[] = [];
  for (let n = 2; n <= 100; n++) {
    if (matchesReference(venue, prev / n, ref)) fits.push(String(n));
    if (matchesReference(venue, prev * n, ref)) fits.push(String(1 / n));
  }
  return fits.length === 1 ? fits[0]! : null;
}

/** 現金增資的那幾格。認購價與認購率只多存起來，還沒有人用：找不到欄位時不寫那一格，不能因此整批不收。 */
function rightsOf(priceCell: unknown, perThousandCell: unknown): ShareBody {
  const [price, perThousand] = [leading(priceCell), leading(perThousandCell)];
  return { rights: true, ...(priceCell === undefined ? {} : { rightsPrice: positive(price) ? price : null }), ...(perThousandCell === undefined ? {} : { rightsRatio: positive(perThousand) ? perShare(perThousand) : null }) };
}

const reportOf = (id: string) => REPORTS.find((r) => r.id === id)!;
const TWSE = 'https://www.twse.com.tw/rwd/zh/';
/** 試出來比網站說的晚的：櫃買 2026-12-31 實測。變更面額與 ETF 分割不用列：早年沒有這種事。 */
const SINCE: Record<string, string> = { 'tpex.dividend': '2007-12-17', 'tpex.reduction': '2013-01-01' };
const table = (id: string, read: (cell: Cell) => ShareBody, detail?: ShareTable['detail']): ShareTable => {
  const report = reportOf(id);
  return { id, venue: report.venue, earliest: SINCE[id] ?? report.earliest, request: (from, to) => requestFor(report, from, to), parse: (body) => rowsOf(report, body, read), ...(detail ? { detail } : {}) };
};
const prices = (cell: (label: RegExp) => unknown): Pick<ShareBody, 'prev' | 'ref'> => {
  const [prev, ref] = [decimal(cell(/收盤/)), decimal(cell(/恢復買賣.*參考價/))];
  return { ...(prev === undefined ? {} : { prev }), ...(ref === undefined ? {} : { ref }) };
};
const byPrices = (venue: Venue) => (cell: (label: RegExp) => unknown): ShareBody => ({ ratio: wholeRatio(venue, cell(/收盤/), cell(/參考價/)) });

/** 明細頁的一列；沒有資料回 undefined。 */
function detailRow(id: string, body: unknown): Cell | undefined {
  const { rows, fields } = tableOf({ id, venue: 'TWSE' }, body);
  if (!rows.length) return undefined;
  const find = finder(id, fields);
  return (label, optional) => rows[0]![find(label, optional)];
}
const detailRequest = (path: string, dateName: string) => (key: string): ShareRequest => {
  const [code = '', date = ''] = key.split(',');
  return { url: `${TWSE}${path}?${new URLSearchParams({ STK_NO: code, [dateName]: date, response: 'json' })}` };
};

export const SHARE_TABLES: readonly ShareTable[] = [
  table('twse.dividend', (cell) => {
    const kind = String(cell(/^權\/息$/) ?? '').trim();
    const total = decimal(cell(/^權值\+息值$/));
    if (kind === '息') return { cash: total ?? null };
    if (kind !== '權' && kind !== '權息') throw new FormatError('twse.dividend：權／息看不懂');
    // 只有合計：配股、現金增資、現金股利各多少在明細頁。
    return { ...(kind === '權息' ? { cash: null } : {}), stock: null, ...(total === undefined ? {} : { total }), detail: String(cell(/^詳細資料$/) ?? '').trim() };
  }, {
    request: detailRequest('exRight/TWT49UDetail', 'T1'),
    parse(body) {
      const cell = detailRow('twse.dividend.detail', body);
      if (!cell) return undefined;
      const [cash, stock] = [leading(cell(/現金股利/)), leading(cell(/無償配股/))];
      const rights = positive(leading(cell(/現金增資/))) || positive(leading(cell(/每千股認購/)));
      if (!positive(cash) && !positive(stock) && !rights) return undefined;
      return { ...(positive(cash) ? { cash } : {}), ...(positive(stock) ? { stock: perShare(stock) } : {}), ...(rights ? rightsOf(cell(/認購金額/, true), cell(/每千股認購/, true)) : {}) };
    },
  }),
  table('twse.reduction', (cell) => ({
    ratio: null, ...(String(cell(/減資原因/) ?? '').includes('退還') ? { refund: null } : {}), ...prices(cell), detail: String(cell(/詳細/) ?? '').trim(),
  }), {
    request: detailRequest('reducation/TWTAVUDetail', 'FILE_DATE'),
    parse(body) {
      const cell = detailRow('twse.reduction.detail', body);
      const kept = cell && leading(cell(/換發/));
      if (!cell || !positive(kept)) return undefined;
      const refund = leading(cell(/退還/));
      return { ratio: perShare(kept), ...(positive(refund) ? { refund } : {}) };
    },
  }),
  table('twse.parValue', byPrices('TWSE')),
  table('twse.etfSplit', byPrices('TWSE')),
  table('tpex.dividend', (cell) => {
    const kind = String(cell(/^權\/息$/) ?? '');
    const [cash, stock] = [decimal(cell(/^現金股利$/)), decimal(cell(/^每仟股無償配股$/))];
    const rights = positive(decimal(cell(/^現金增資股數$/)));
    if (!/[權息]/.test(kind)) throw new FormatError('tpex.dividend：權／息看不懂');
    return {
      ...(positive(cash) ? { cash } : kind.includes('息') ? { cash: null } : {}),
      ...(positive(stock) ? { stock: perShare(stock) } : kind.includes('權') && !rights ? { stock: null } : {}),
      ...(rights ? rightsOf(cell(/^現金增資認購價$/, true), cell(/^按持股比例仟股認購$/, true)) : {}),
    };
  }),
  table('tpex.reduction', (cell) => {
    const html = cell(/詳細/);
    const [kept, refund, added] = [leading(inHtml(html, '每壹仟股換發新股票')), leading(inHtml(html, '每股退還股款')), leading(inHtml(html, '現金增資配股率'))];
    return { ratio: positive(kept) ? perShare(kept) : null, ...(positive(refund) ? { refund } : refund === undefined ? { refund: null } : {}), ...(positive(added) ? { rights: true as const } : {}), ...prices(cell) };
  }),
  table('tpex.parValue', (cell) => { const ratio = leading(inHtml(cell(/詳細/), '變更股票面額換股率')); return { ratio: positive(ratio) ? ratio : null, ...prices(cell) }; }),
  table('tpex.etfSplit', byPrices('TPEX')),
  table('tpex.etfReverse', byPrices('TPEX')),
];

type Field = 'day' | 'code' | 'kind' | 'cash' | 'stock' | 'rights';
const forecast = (id: string, names: Record<Field, string>) => (body: unknown): ShareRow[] => {
  if (!Array.isArray(body)) throw new FormatError(`${id}：回應不是一列一列的資料`);
  return body.map((raw: unknown) => {
    const row = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    for (const name of Object.values(names)) if (!(name in row)) throw new FormatError(`${id}：少了 ${name}`);
    const kind = String(row[names.kind]);
    if (!/[權息]/.test(kind)) throw new FormatError(`${id}：權／息看不懂`);
    const [cash, stock] = [decimal(row[names.cash]), decimal(row[names.stock])];
    const rights = positive(decimal(row[names.rights]));
    return {
      ...keyOf(id, row[names.day], row[names.code]),
      body: {
        // 還沒公告的是空的、「尚未公告」或 0。
        ...(positive(cash) ? { cash } : kind.includes('息') ? { cash: null } : {}),
        ...(positive(stock) ? { stock } : kind.includes('權') && !rights ? { stock: null } : {}),
        ...(rights ? { rights: true as const } : {}),
      },
    };
  });
};
export const FORECAST_TABLES: readonly ForecastTable[] = [
  { id: 'twse.forecast', venue: 'TWSE', site: 'TWSE-OPENAPI', url: 'https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL', parse: forecast('twse.forecast', { day: 'Date', code: 'Code', kind: 'Exdividend', cash: 'CashDividend', stock: 'StockDividendRatio', rights: 'SubscriptionRatio' }) },
  { id: 'tpex.forecast', venue: 'TPEX', site: 'TPEX-OPENAPI', url: 'https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost', parse: forecast('tpex.forecast', { day: 'ExRrightsExDividendDate', code: 'SecuritiesCompanyCode', kind: 'ExRrightsExDividend', cash: 'CashDividend', stock: 'StockDividendRatio', rights: 'SubscriptionRatioToNewSharesIssued' }) },
];

/**
 * ETF 的配息與發放日：只有證交所上市的，不帶日期問只有今年的（以前的年份從雲端問兩次都被擋）。
 * 換成公告的樣子，和公司的發放日存在一起、一起跟著 K 棒的私人 repo 走。發言日沒有，寫除息日。
 */
export const ETF_PAYOUTS = {
  id: 'twse.etfPayout', url: `${TWSE}ETF/etfDiv?response=json`,
  parse(body: unknown): Notice[] {
    const { rows, fields } = tableOf({ id: 'twse.etfPayout', venue: 'TWSE' }, body);
    if (!rows.length) return [];
    const find = finder('twse.etfPayout', fields);
    const [code, exDay, payDay, amount] = [find(/證券代號/), find(/除息交易日/), find(/發放日/), find(/收益分配金額/)];
    return rows.map((row) => {
      const key = keyOf('twse.etfPayout', row[exDay], row[code]);
      return { venue: 'TWSE', code: key.code, day: key.day, time: '000000', subject: 'ETF 收益分配', clause: '', text: [exDay, payDay, amount].map((i) => `${String(fields![i])}:${String(row[i] ?? '')}`).join('\n') };
    });
  },
};

/** 發行量加權股價報酬指數（含息的大盤）。 */
export interface IndexDay { day: string; value: string }
export const TOTAL_RETURN = {
  id: 'twse.totalReturn',
  /** 第一筆；更早沒有這個指數。 */
  earliest: '2003-01-02',
  /** 當月的，官方給程式用的。 */
  latest: { site: 'TWSE-OPENAPI' as Site, url: 'https://openapi.twse.com.tw/v1/indicesReport/MFI94U' },
  month: (month: string): ShareRequest => ({ url: `${TWSE}TAIEX/MFI94U?${new URLSearchParams({ date: `${month.replace('-', '')}01`, response: 'json' })}` }),
  parse(body: unknown): IndexDay[] {
    const pairs = Array.isArray(body)
      ? body.map((r: unknown) => { const row = (r ?? {}) as Record<string, unknown>; return [row.Date, row.TAIEXTotalReturnIndex]; })
      : tableOf({ id: 'twse.totalReturn', venue: 'TWSE' }, body).rows;
    const out = pairs.map((row) => {
      const [day, value] = [parseDate(row[0]), decimal(row[1])];
      if (!day || !positive(value)) throw new FormatError('twse.totalReturn：日期或指數看不懂');
      return { day, value };
    });
    return out;
  },
};
