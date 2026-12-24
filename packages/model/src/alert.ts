// 到價提醒的條件與觸發規則（docs/tasks/first-release-batch1.md 第 4 段 4a）：伺服器判斷、網頁 App 顯示與設定時預先算，共用這一份。
// 都是不碰檔案與網路的純計算。條件照核心格式草案第 4 節的 conditions（id、params，輸出真假）寫，之後選股掃描共用。
// - 價位一律是整數價（草案 1.2）；漲跌幅的參數是「萬分之一」（bp，1 是 0.01%），換算成價位時漲的往上取到升降單位、跌的往下取。
// - 判斷用「穿越」：每條提醒記著價格目前在條件的哪一邊（pending 還沒到、met 已經到、unknown 不知道），
//   一筆成交讓它從還沒到變成已經到才觸發；剛好相等算到（≥、≤）。
// - 哪些成交算數：試撮、零股、盤後定價不算，時間照 K 棒合成同一套（minuteBarStart，草案 1.8）。
import { minuteBarStart } from './bars.ts';
import type { TickRule } from './market.ts';
import { formatPrice, roundToTick, tickSize } from './price.ts';
import type { Trade, Venue } from './types.ts';

/**
 * 條件：成交價 ≥ X、≤ X、漲幅 ≥ +Y%、跌幅 ≤ −Y%（相對當天的參考價）；破當日低、過當日高（草稿 P10，使用者 2026-12-15）。
 * 破當日低／過當日高不用填價位（value 是 0）：價位是設定那一刻（換日後是當天第一筆成交）的當天最低減一、最高加一
 * （價格是整數，≤ 最低 − 1 就是比最低還低），之後的當天最低、最高不會在觸發之前變（變了就是觸發的那一筆）。
 */
export const ALERT_CONDITIONS = ['price.gte', 'price.lte', 'change.gte', 'change.lte', 'day.low', 'day.high'] as const;
export type AlertCondition = (typeof ALERT_CONDITIONS)[number];

/** 價格目前在條件的哪一邊。 */
export type AlertSide = 'pending' | 'met' | 'unknown';

/** 漲跌幅的參數範圍（萬分之一）：0.01% 到 99%。超出當天的漲跌停照樣可以設（設定時提示今天碰不到）。 */
export const CHANGE_BP_MIN = 1;
export const CHANGE_BP_MAX = 9_900;

export const isAlertCondition = (value: unknown): value is AlertCondition => typeof value === 'string' && (ALERT_CONDITIONS as readonly string[]).includes(value);

/** 往上的條件（≥）：價格高於或等於價位算到。 */
export const isUpCondition = (condition: AlertCondition): boolean => condition === 'price.gte' || condition === 'change.gte' || condition === 'day.high';
export const isChangeCondition = (condition: AlertCondition): boolean => condition === 'change.gte' || condition === 'change.lte';
/** 破當日低、過當日高（不用填價位）。 */
export const isDayExtremeCondition = (condition: AlertCondition): boolean => condition === 'day.low' || condition === 'day.high';
/** 價位每天重算的（漲跌幅照當天參考價、破當日低／過當日高照當天的高低）：價位不是今天算的不判斷。 */
export const isDailyLevelCondition = (condition: AlertCondition): boolean => isChangeCondition(condition) || isDayExtremeCondition(condition);

/** 破當日低／過當日高的價位：當天最低減一、最高加一（整數價，比最低還低、比最高還高才算到）。 */
export const extremeLevel = (condition: AlertCondition, extreme: number): number => (isUpCondition(condition) ? extreme + 1 : extreme - 1);

/** 畫在圖上、寫在清單上的價位：破當日低／過當日高寫當天的最低、最高（不是內部多減、多加的那一點），其他照價位。 */
export const shownLevel = (condition: AlertCondition, level: number): number =>
  (isDayExtremeCondition(condition) ? (isUpCondition(condition) ? level - 1 : level + 1) : level);

/** 這筆成交算不算數：試撮、零股、盤後定價、開盤前與 14:00 以後的都不算（和 K 棒合成同一套規則）。 */
export function countsForAlert(trade: Pick<Trade, 'ts' | 'trial' | 'session' | 'marketSession'>, venue: Venue): boolean {
  if ((trade.session ?? 'regular') !== 'regular') return false;
  return minuteBarStart(trade, venue) !== undefined;
}

/**
 * 設定的價格對齊到升降單位：對不齊的四捨五入到最近的一檔（剛好在中間的往上）。跨區間的分界時，
 * 往下那一檔用它自己所在區間的升降單位（10.02 元 → 10.00，10.03 元 → 10.05）。
 */
export function alignPrice(rule: TickRule, price: number): number {
  if (!Number.isSafeInteger(price) || price < 1) throw new RangeError('價格要是正整數');
  if (price % tickSize(rule, price) === 0) return price;
  const up = roundToTick(rule, price, 'up');
  let down = roundToTick(rule, price, 'down');
  // 往下調可能掉到下一個區間：那裡的升降單位比較小，down 本身一定在那個區間的升降單位上。
  if (down < 1) down = up;
  return price - down < up - price ? down : up;
}

/**
 * 漲跌幅的提醒換算成當天的價位：漲的 reference × (1 + bp/10000) 往上取到升降單位，跌的 reference × (1 − bp/10000) 往下取。
 * 用整數算，沒有小數的誤差。跌的最低到一個最小單位。
 */
export function changeLevel(rule: TickRule, reference: number, bp: number, up: boolean): number {
  if (!Number.isSafeInteger(reference) || reference < 1) throw new RangeError('參考價要是正整數');
  if (!Number.isSafeInteger(bp) || bp < CHANGE_BP_MIN || bp > CHANGE_BP_MAX) throw new RangeError('漲跌幅超出範圍');
  if (up) {
    const raw = Math.ceil((reference * (10_000 + bp)) / 10_000);
    return roundToTick(rule, raw, 'up');
  }
  const raw = Math.floor((reference * (10_000 - bp)) / 10_000);
  return Math.max(roundToTick(rule, Math.max(raw, 1), 'down'), 1);
}

/** 價格 p 是否已經到了這個條件的價位。 */
export const reached = (condition: AlertCondition, level: number, price: number): boolean => (isUpCondition(condition) ? price >= level : price <= level);

export type AlertStep =
  /** 邊沒變。 */
  | { kind: 'same' }
  /** 邊變了、不觸發（不知道的第一筆只定邊；已經到的離開；今天已經觸發過的再回來）。 */
  | { kind: 'side'; side: Exclude<AlertSide, 'unknown'> }
  /** 從還沒到變成已經到：觸發。 */
  | { kind: 'trigger' };

/**
 * 一筆算數的成交對一條提醒的影響（穿越規則）。firedToday：這條今天已經觸發過（同一條一天最多一次）。
 * 呼叫的人負責：停用的、還沒有價位的（等今天的參考價）不要呼叫。
 */
export function step(condition: AlertCondition, level: number, side: AlertSide, price: number, firedToday: boolean): AlertStep {
  const now = reached(condition, level, price);
  if (side === 'unknown') return { kind: 'side', side: now ? 'met' : 'pending' };
  if (side === 'pending' && now) return firedToday ? { kind: 'side', side: 'met' } : { kind: 'trigger' };
  if (side === 'met' && !now) return { kind: 'side', side: 'pending' };
  return { kind: 'same' };
}

/** 價位超出當天的漲跌停：今天碰不到（照樣可以設）。 */
export function unreachableToday(condition: AlertCondition, level: number, limits: { limitUp?: number | undefined; limitDown?: number | undefined }): boolean {
  if (isUpCondition(condition)) return limits.limitUp !== undefined && level > limits.limitUp;
  return limits.limitDown !== undefined && level < limits.limitDown;
}

/** 通知的 tag：同一條、同一個交易日的補送與重送在手機上合成一則。 */
export const alertTag = (alertId: string, tradingDay: string): string => `alert:${alertId}:${tradingDay}`;

/** 漲跌幅寫成文字（萬分之一 → 「2.5%」），小數點後最多兩位、去掉多的 0。 */
export function formatBp(bp: number): string {
  const whole = Math.floor(bp / 100);
  const frac = String(bp % 100).padStart(2, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}%` : `${whole}%`;
}

/**
 * 條件寫成給人看的字（通知的內文與畫面共用）：「漲到 51.00」「漲幅到 +3%（51.50）」「破當日低（49.80）」。
 * level 是今天換算的價位（漲跌幅、破當日低／過當日高的才寫；後兩種寫當天的最低、最高）。
 */
export function describeCondition(alert: { condition: AlertCondition; value: number }, decimals: number, level?: number): string {
  const fmt = (p: number) => formatPrice(p, decimals);
  switch (alert.condition) {
    case 'price.gte': return `漲到 ${fmt(alert.value)}`;
    case 'price.lte': return `跌到 ${fmt(alert.value)}`;
    case 'change.gte': return `漲幅到 +${formatBp(alert.value)}${level === undefined ? '' : `（${fmt(level)}）`}`;
    case 'change.lte': return `跌幅到 −${formatBp(alert.value)}${level === undefined ? '' : `（${fmt(level)}）`}`;
    case 'day.low': return `破當日低${level === undefined ? '' : `（${fmt(shownLevel(alert.condition, level))}）`}`;
    case 'day.high': return `過當日高${level === undefined ? '' : `（${fmt(shownLevel(alert.condition, level))}）`}`;
  }
}
