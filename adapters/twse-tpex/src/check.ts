// 當裁判（docs/tasks/twse-tpex-adapter.md 3.7）：拿官方的事件對照我們現在存的事件（FinLab 的表與反推的），和 FinLab 的還原價比。
// - 還原倍數 ＝ 那天之後每一筆事件的「參考價 ÷ 前一天收盤」相乘（和 FinLab 轉接器的核對同一個算法）。
// - 「換成官方的」：同一天官方有的用官方的，官方有、我們沒有的加進來，我們有、官方沒有的留著（官方的表有起始日，早年的靠反推）。
// - 每一檔歸一類：fixed（換了就對）、same（官方和我們一樣，還是對不上：FinLab 的還原價自己怪，或官方也沒有那筆）、
//   differs（不一樣，換了也對不上）；原本就對、換了反而不對的另外數（broken）。
import type { CorporateAction, InstrumentId } from '@istock/sdk';

export const CHECK_TOLERANCE = 0.005;
/** 同一天的參考價差多少算「不一樣」。 */
const SAME_TOLERANCE = 0.0005;

export interface FinlabRatio {
  /** FinLab 核對的那天（最早有資料的那天）。 */
  day: string;
  /** FinLab 的還原價在那天的倍數（除以最後那天的）。 */
  ratio: number;
}

export type Category = 'fixed' | 'same' | 'differs';

export interface DayDiff {
  tradingDay: string;
  /** officialOnly：官方有、我們沒有；oursOnly：我們有、官方沒有（只算官方那種表有涵蓋的日子）；price：兩邊都有、參考價不同。 */
  what: 'officialOnly' | 'oursOnly' | 'price';
  /** 我們的、官方的倍數（沒有的那邊寫 1）。 */
  ours: number;
  official: number;
}

export interface InstrumentVerdict {
  instrument: InstrumentId;
  category: Category;
  /** 和 FinLab 差多少（換之前、換之後；0.01 是 1%）。 */
  before: number;
  after: number;
  days: DayDiff[];
}

export interface CheckSummary {
  /** 有 FinLab 倍數的檔數。 */
  checked: number;
  /** 換之前、換之後差超過 0.5% 的檔數。 */
  failingBefore: number;
  failingAfter: number;
  fixed: number;
  same: number;
  differs: number;
  /** 原本對、換了反而不對。 */
  broken: number;
  /** 全部檔的事件逐筆比：官方有我們沒有、我們有官方沒有、參考價不同、一樣。 */
  officialOnly: number;
  oursOnly: number;
  priceDiffers: number;
  agree: number;
}

const factor = (e: CorporateAction) => (e.prevClose > 0 ? e.referencePrice / e.prevClose : 1);

/** 某天之後所有事件的倍數相乘。 */
export function cumulative(events: readonly CorporateAction[], after: string): number {
  let f = 1;
  for (const e of events) if (e.tradingDay > after) f *= factor(e);
  return f;
}

const off = (ours: number, finlab: number) => Math.abs(ours / finlab - 1);

/** 官方那種表最早涵蓋到哪天（這天以前我們有、官方沒有的不算「我們多的」）。 */
export type Coverage = (kind: CorporateAction['kind'], instrument: InstrumentId) => string | undefined;

export function judge(input: {
  finlab: ReadonlyMap<InstrumentId, FinlabRatio>;
  ours: (instrument: InstrumentId) => readonly CorporateAction[];
  official: ReadonlyMap<InstrumentId, readonly CorporateAction[]>;
  coverage: Coverage;
}): { summary: CheckSummary; verdicts: InstrumentVerdict[] } {
  const summary: CheckSummary = { checked: 0, failingBefore: 0, failingAfter: 0, fixed: 0, same: 0, differs: 0, broken: 0, officialOnly: 0, oursOnly: 0, priceDiffers: 0, agree: 0 };
  const verdicts: InstrumentVerdict[] = [];
  for (const [instrument, fl] of input.finlab) {
    if (!(fl.ratio > 0)) continue;
    summary.checked++;
    const ours = input.ours(instrument);
    const official = input.official.get(instrument) ?? [];
    const oursByDay = new Map(ours.map((e) => [e.tradingDay, e]));
    const offByDay = new Map(official.map((e) => [e.tradingDay, e]));
    const days: DayDiff[] = [];
    const merged: CorporateAction[] = [];
    for (const e of official) {
      merged.push(e);
      const o = oursByDay.get(e.tradingDay);
      if (!o) { days.push({ tradingDay: e.tradingDay, what: 'officialOnly', ours: 1, official: factor(e) }); continue; }
      if (Math.abs(factor(o) / factor(e) - 1) > SAME_TOLERANCE) days.push({ tradingDay: e.tradingDay, what: 'price', ours: factor(o), official: factor(e) });
      else summary.agree++;
    }
    for (const o of ours) {
      if (offByDay.has(o.tradingDay)) continue;
      merged.push(o);
      const from = input.coverage(o.kind, instrument);
      if (o.kind && from && o.tradingDay >= from) days.push({ tradingDay: o.tradingDay, what: 'oursOnly', ours: factor(o), official: 1 });
    }
    for (const d of days) {
      if (d.what === 'officialOnly') summary.officialOnly++;
      else if (d.what === 'oursOnly') summary.oursOnly++;
      else summary.priceDiffers++;
    }
    const before = off(cumulative(ours, fl.day), fl.ratio);
    const after = off(cumulative(merged, fl.day), fl.ratio);
    const failBefore = before > CHECK_TOLERANCE;
    const failAfter = after > CHECK_TOLERANCE;
    if (failBefore) summary.failingBefore++;
    if (failAfter) summary.failingAfter++;
    if (!failBefore) {
      if (failAfter) summary.broken++;
      continue;
    }
    const relevant = days.filter((d) => d.tradingDay > fl.day);
    const category: Category = !failAfter ? 'fixed' : relevant.length === 0 ? 'same' : 'differs';
    summary[category]++;
    days.sort((a, b) => Math.abs(Math.log(b.ours / b.official)) - Math.abs(Math.log(a.ours / a.official)));
    verdicts.push({ instrument, category, before, after, days: days.slice(0, 5) });
  }
  verdicts.sort((a, b) => b.after - a.after);
  return { summary, verdicts };
}
