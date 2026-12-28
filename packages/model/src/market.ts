// 市場規則（docs/plans/core-formats.md 4.1、D-010）：時區、交易時段、休市日、商品種類與升降單位。
// 規則是市場模組（modules/market-*）說明書裡的資料，這裡只有「照規則算」，不認得任何一個市場。
// 每個程式的進入點要先把規則交給 installMarkets()（伺服器 apps/server/src/markets.ts、網頁 App apps/web/src/markets.ts）：
// 漏了的話，第一次用到就丟出錯誤，不會當成「不認得的市場代碼」默默擋掉。
import type { Instrument, Micros, TradingDay, Venue } from './types.ts';

/** 一段價格區間的升降單位：price >= from 時用 tick（都是整數價）。 */
export interface TickBand { from: number; tick: number }
export interface TickRule {
  name: string;
  decimals: number;
  bands: readonly TickBand[];
  /** 成交可以落在兩個升降單位中間（美股在交易所外撮合的）：換算價格時四捨五入到 decimals 位，不當成來源的資料有問題。 */
  offTick?: boolean | undefined;
}

/** 一段交易時段。時刻是當地時間 HH:MM，24:00 以後是隔天（29:00 是隔天 05:00）。 */
export interface SessionRule {
  id: string;
  /** 畫面上的名稱（夜盤、日盤）；一天只有一段的不用寫。 */
  title?: string | undefined;
  /**
   * 開盤在哪一天：same（不寫就是）是交易日當天，previous 是前一個交易日（期貨的夜盤：星期一的從星期五晚上開始），
   * dayBefore 是前一個日曆日（美股的夜盤：星期一的從星期日晚上開始，交易日的前一晚才有）。
   */
  on?: 'same' | 'previous' | 'dayBefore' | undefined;
  /** 盤外（美股的夜盤、盤前、盤後）：不算進日 K、開盤價與當天的高低。 */
  extended?: boolean | undefined;
  open: string;
  close: string;
  /** 收盤之後到這個時刻的成交，併進收盤前最後一根 K 棒。 */
  lateUntil: string;
  preopen?: string | undefined;
  openingAuction?: string | undefined;
  closingAuction?: string | undefined;
}

/** 某個交易日和平常不一樣：只開列出來的那幾段，要改時刻的另外寫。 */
export interface SessionException {
  day: TradingDay;
  sessions: readonly ({ id: string } & { [K in Exclude<keyof SessionRule, 'id' | 'on' | 'title' | 'extended'>]?: string | undefined })[];
}

export interface HolidayRules {
  /** 表上有的年份；別的年份是「不知道」，照交易日處理。 */
  years: readonly number[];
  /** 休市日（星期一到五裡的）；name 給人核對，不顯示在畫面上。 */
  closed: readonly { day: TradingDay; name: string }[];
  exceptions?: readonly SessionException[] | undefined;
}

/** 一種商品（Instrument.kind）的規則。 */
export interface KindRules {
  /** 一個交易單位幾股；指數與期貨是 1。 */
  lotSize: number;
  tickRule: string;
  /** 成交金額＝價格 × 數量 × 它；不寫是 1。 */
  multiplier?: number | undefined;
  /** 參考價和前一天收盤不同算不算除權息；不寫是算。 */
  corporateActions?: boolean | undefined;
  /** 有沒有每天的漲跌停價；不寫是照原本的算（股票 ±10%），false 是沒有（美股）。 */
  priceLimit?: boolean | undefined;
  /** 每個月換一次的連續合約（期貨近月）：哪一天結算；不寫是沒有換月。結算日的下一個交易日起是新的月份。 */
  settlement?: SettlementRule | undefined;
}

/** 每個月的結算日：第 week 個星期 weekday（0 是星期日），遇到休市順延；到期的月份那天交易到 close（當地時間 HH:MM）。 */
export interface SettlementRule { week: number; weekday: number; close: string }

export interface MarketRules {
  id: string;
  title: string;
  venues: readonly Venue[];
  /** IANA 時區名稱。 */
  timeZone: string;
  /** 沒有日光節約時間的時區寫固定的時差（+08:00）；沒寫就照 timeZone 查那個時刻的時差。 */
  utcOffset?: string | undefined;
  /** 畫面與推播上的時間用哪個時區寫（IANA 名稱）；不寫是 timeZone。只管顯示，交易日與 K 棒的切法照 timeZone。 */
  displayTimeZone?: string | undefined;
  currency: string;
  sessions: readonly SessionRule[];
  /** 不寫是星期一到五都開（模擬行情）。 */
  holidays?: HolidayRules | undefined;
  kinds: Readonly<Partial<Record<Instrument['kind'], KindRules>>>;
  tickRules?: readonly TickRule[] | undefined;
  /** search：商品太多，清單留在伺服器，裝置搜尋時才問；只查有人要的那幾檔的商品資料與快照。不寫是整份清單都送裝置。 */
  listing?: 'search' | undefined;
  /** 買賣價（五檔）每檔每秒最多送裝置幾次，停下來時最後一筆一定送到；不寫是每一筆都送。伺服器自己照樣用每一筆。 */
  booksPerSecond?: number | undefined;
  /** 來源的買賣價有幾檔（1～5）；不寫是 5 檔。 */
  bookLevels?: number | undefined;
  /** 即時的逐筆成交不是全部（美股不送零股），累計量與累計金額才是：1 分 K 的量與成交金額用累計的差算。不寫是每一筆都送。 */
  partialTrades?: boolean | undefined;
}

/** 一段時段換成分鐘（從開盤那一天當地的 00:00 起算，超過 1440 是隔天）。 */
export interface SessionTimes {
  id: string;
  title?: string | undefined;
  /** 開在交易日之前的晚上（說明書的 on 是 previous 或 dayBefore）。 */
  previous: boolean;
  /** previous 的那一段開在前一個日曆日，不是前一個交易日。 */
  dayBefore?: true | undefined;
  /** 盤外的那一段。 */
  extended?: true | undefined;
  open: number;
  close: number;
  lateUntil: number;
  preopen?: number | undefined;
  openingAuction?: number | undefined;
  closingAuction?: number | undefined;
}

/** 裝好的市場規則。 */
export interface Market {
  readonly rules: MarketRules;
  readonly sessions: readonly SessionTimes[];
  /** 和平常不一樣的交易日有哪幾段。 */
  readonly exceptions: ReadonlyMap<TradingDay, readonly SessionTimes[]>;
  /** 休市日與表上有的年份；undefined 是沒有表（每年星期一到五都開）。 */
  readonly holidays: { readonly days: ReadonlySet<TradingDay>; readonly years: ReadonlySet<number> } | undefined;
  /** 這個時間點和 UTC 差幾分鐘（東邊是正的）。 */
  offsetAt(ts: Micros): number;
  /** 同上，畫面上寫時間用的（說明書的 displayTimeZone；沒寫就是 offsetAt）。 */
  displayOffsetAt(ts: Micros): number;
}

const MICROS = 60_000_000;
const DAY_MICROS = 1440 * MICROS;

/** HH:MM（可以超過 24:00）換成分鐘；寫法不對丟出錯誤。 */
export function clockMinutes(text: string): number {
  const m = /^(\d{2}):([0-5]\d)$/.exec(text);
  if (!m || Number(m[1]) >= 48) throw new Error(`時刻要寫成 HH:MM（隔天的寫 24:00 以上）：${text}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** +08:00、-05:30 換成分鐘。 */
export function offsetMinutes(text: string): number {
  const m = /^([+-])(0\d|1[0-4]):([0-5]\d)$/.exec(text);
  if (!m) throw new Error(`時差要寫成 +08:00：${text}`);
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

/** 照 IANA 時區查時差：每 15 分鐘查一次就記住（日光節約時間只在整刻換）。 */
export function zoneOffset(timeZone: string): (ts: Micros) => number {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const known = new Map<number, number>();
  return (ts) => {
    const key = Math.floor(ts / (15 * MICROS));
    let offset = known.get(key);
    if (offset === undefined) {
      const utc = key * 15 * 60_000;
      const part: Record<string, number> = {};
      for (const { type, value } of format.formatToParts(utc)) part[type] = Number(value);
      offset = (Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!) - utc) / 60_000;
      if (known.size >= 4096) known.clear();
      known.set(key, offset);
    }
    return offset;
  };
}

function sessionTimes(rule: SessionRule): SessionTimes {
  const at = (text: string | undefined) => (text === undefined ? undefined : clockMinutes(text));
  return {
    id: rule.id, title: rule.title, previous: rule.on === 'previous' || rule.on === 'dayBefore',
    ...(rule.on === 'dayBefore' ? { dayBefore: true } : {}), ...(rule.extended ? { extended: true } : {}), open: clockMinutes(rule.open), close: clockMinutes(rule.close), lateUntil: clockMinutes(rule.lateUntil),
    preopen: at(rule.preopen), openingAuction: at(rule.openingAuction), closingAuction: at(rule.closingAuction),
  };
}

/** 那個交易日有開的那幾段（照平常的順序）。 */
function exceptionSessions(rules: MarketRules, exception: SessionException): SessionTimes[] {
  const changes = new Map(exception.sessions.map((s) => [s.id, s]));
  return rules.sessions.filter((s) => changes.has(s.id)).map((s) => sessionTimes({ ...s, ...changes.get(s.id) } as SessionRule));
}

/** 把一份規則換成算得快的樣子（不登記；installMarkets 會叫它，測試與檢查也用）。 */
export function compileMarket(rules: MarketRules): Market {
  const { holidays } = rules;
  const fixed = rules.utcOffset === undefined ? undefined : offsetMinutes(rules.utcOffset);
  const offsetAt = fixed === undefined ? zoneOffset(rules.timeZone) : () => fixed;
  return {
    rules,
    sessions: rules.sessions.map(sessionTimes),
    exceptions: new Map((holidays?.exceptions ?? []).map((e) => [e.day, exceptionSessions(rules, e)])),
    holidays: holidays && { days: new Set(holidays.closed.map((c) => c.day)), years: new Set(holidays.years) },
    offsetAt,
    displayOffsetAt: rules.displayTimeZone === undefined ? offsetAt : zoneOffset(rules.displayTimeZone),
  };
}

const markets: Market[] = [];
const byVenue = new Map<Venue, Market>();
const ticks = new Map<string, TickRule>();

/** 登記市場規則：程式一開始叫一次。市場代碼、規則的 id 或升降單位的名稱重複時丟出錯誤。 */
export function installMarkets(list: readonly MarketRules[]): void {
  for (const rules of list) {
    const market = compileMarket(rules);
    const taken = rules.venues.find((v) => byVenue.has(v)) ?? rules.tickRules?.find((t) => ticks.has(t.name))?.name
      ?? (markets.some((m) => m.rules.id === rules.id) ? rules.id : undefined);
    if (taken !== undefined) throw new Error(`市場規則重複：${taken}`);
    markets.push(market);
    for (const venue of rules.venues) byVenue.set(venue, market);
    for (const rule of rules.tickRules ?? []) ticks.set(rule.name, rule);
  }
}

/** 還沒裝市場規則就用到：是程式的錯，不能當成「不認得的代碼」。 */
export function requireMarkets(): void {
  if (!markets.length) throw new Error('還沒裝市場規則（installMarkets）：程式的進入點要先載入 markets.ts');
}

export function installedMarkets(): readonly Market[] {
  requireMarkets();
  return markets;
}

/** 這個市場代碼照哪一份規則；不認得的丟出錯誤。 */
export function marketOf(venue: Venue): Market {
  const market = byVenue.get(venue);
  if (market) return market;
  requireMarkets();
  throw new Error(`不認得的市場代碼：${venue}`);
}

/** 清單留在伺服器的市場（說明書的 listing 是 search）；別的市場、不認得的代碼是 undefined。 */
export function serverListed(venue: string): Market | undefined {
  const market = byVenue.get(venue);
  return market?.rules.listing === 'search' ? market : undefined;
}

/** 這個市場的這一種商品的規則；說明書沒寫的種類是 undefined。 */
export const kindRules = (venue: Venue, kind: Instrument['kind']): KindRules | undefined => marketOf(venue).rules.kinds[kind];

/** 升降單位的規則表（price.ts 的函式用）；規則寫在市場模組的 tickRules。 */
export function tickRule(name: string): TickRule {
  const rule = ticks.get(name);
  if (rule) return rule;
  requireMarkets();
  throw new Error(`不認得的升降單位規則：${name}`);
}

/**
 * 當地時間（把它當成 UTC 算出來的微秒）換成時間點。日光節約時間開始時跳過的那一小時往後順延，
 * 結束時重複的那一小時取前面那一個。
 */
export function localMicrosToTs(market: Market, local: Micros): Micros {
  const before = market.offsetAt(local - DAY_MICROS);
  const after = market.offsetAt(local + DAY_MICROS);
  const early = local - before * MICROS;
  if (before === after || market.offsetAt(early) === before) return early;
  const late = local - after * MICROS;
  return market.offsetAt(late) === after ? late : early;
}
