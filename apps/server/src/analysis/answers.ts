// 回答畫面的六種查詢（docs/tasks/trade-analysis.md 3.10、packages/model 的 analysis.ts）。在算的那個執行緒裡，直接寫成 JSON 的文字：主執行緒不用拆開。
// 每一則都有回答：寫法不對是 badQuery，算的時候出錯、或大到會把連線撐斷的是 failed。內容與錯誤都不寫進 log。
import { isDay } from '@istock/accounting';
import { ANALYSIS_MAX_EPISODES, ANALYSIS_MAX_PATHS } from '@istock/model';
import type { AnalysisReport, EpisodeRow } from '@istock/model';
import { underwater } from '@istock/trade-analysis';
import type { Analysis, AnalysisInput, Period, Selection } from '@istock/trade-analysis';
import { refused } from './refused.ts';

/** 一則回答最多幾個位元組：一條連線排得下 4 MB（net/session.ts 的 maxBytes），留一點給行情。 */
export const REPLY_MAX_BYTES = 3 * 1024 * 1024;

/** 四捨五入到分的欄位；其他的到小數第 6 位。 */
const MONEY = new Set(['pnl', 'realized', 'unrealized', 'dividends', 'refunds', 'brokerRealized', 'rebates', 'difference', 'openCost', 'fee', 'tax', 'other', 'interest', 'borrowFee', 'unsplit', 'total', 'traded', 'priceGain', 'amount', 'refund', 'value', 'cost', 'costs', 'sold', 'invested', 'mfe', 'mae', 'giveback']);
const round = (n: number, digits: number): number => {
  // NaN、無限大在 JSON 會變成 null，看起來像沒有：寧可整則說算錯。
  if (!Number.isFinite(n)) throw new RangeError('不是數字');
  const times = 10 ** digits;
  const value = Math.round(n * times) / times;
  return value === 0 ? 0 : value;
};
/** 每個數字照規定的位數四捨五入。陣列裡的照陣列的欄位；Figure（只有 value、或加 why）裡的可能是比率，一律 6 位。 */
function tidy(value: unknown, key: string): unknown {
  if (typeof value === 'number') return round(value, MONEY.has(key) ? 2 : 6);
  if (Array.isArray(value)) return value.map((v) => tidy(v, key));
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value);
  if (entries.length === 1 && entries[0]![0] === 'value') return { value: tidy(entries[0]![1], '') };
  return Object.fromEntries(entries.map(([k, v]) => [k, tidy(v, k)]));
}
const short = (values: readonly number[]): number[] => values.map((v) => round(v, 4));

type Ask = Record<string, unknown>;
class BadQuery extends Error {}
const need = (ok: boolean): void => { if (!ok) throw new BadQuery(); };
function periodOf(ask: Ask): Period {
  const { from, to } = ask;
  need((from === undefined || isDay(from)) && (to === undefined || isDay(to)));
  const period = { ...(from === undefined ? {} : { from: from as string }), ...(to === undefined ? {} : { to: to as string }) };
  need(period.from === undefined || period.to === undefined || period.from <= period.to);
  return period;
}
const idsOf = (ids: unknown): number[] => { need(Array.isArray(ids) && ids.length <= ANALYSIS_MAX_PATHS && ids.every((id) => Number.isSafeInteger(id))); return ids as number[]; };

export interface Answers {
  /** 回 AnalysisReply 的 JSON。 */
  answer(query: unknown): string;
  /** 那個帳戶的那一檔、那一天有沒有除息：實收要掛得上去才存。 */
  hasDividend(account: string, instrument: string, day: string): boolean;
}
export function createAnswers(analysis: Analysis, input: Pick<AnalysisInput, 'marks'>, names: Readonly<Record<string, string>>, max = { episodes: ANALYSIS_MAX_EPISODES, bytes: REPLY_MAX_BYTES }): Answers {
  let counted: ReadonlySet<number> | undefined;
  /** 算得出勝負的那幾段；paths、afterPaths 只給它們。 */
  const isCounted = (id: number): boolean => (counted ??= new Set(analysis.report().episodes.list.map((e) => e.id))).has(id);
  const perEpisode = <T>(ids: unknown, of: (id: number) => T | null): Record<number, T> => Object.fromEntries(idsOf(ids).filter(isCounted).flatMap((id) => { const v = of(id); return v === null ? [] : [[id, v]]; }));

  const report = (ask: Ask, maxEpisodes: number): { value: unknown; rows: number } => {
    need(['all', 'trade', 'long'].includes(ask.selection as string));
    const period = { ...periodOf(ask), selection: ask.selection as Selection };
    const whole = analysis.report(period);
    const { list, ...episodes } = whole.episodes;
    const spans = analysis.spans(period);
    // 太多時只留最近結束的，還抱著的算最近。
    const all = [...list, ...spans].map((e) => ({ id: e.id, end: e.close ?? '9999-12-31' }));
    const omitted = Math.max(0, all.length - maxEpisodes);
    const kept = new Set(omitted ? all.sort((a, b) => (a.end < b.end ? 1 : a.end > b.end ? -1 : 0)).slice(0, maxEpisodes).map((e) => e.id) : []);
    const keep = <T extends { id: number }>(rows: readonly T[]): readonly T[] => (omitted ? rows.filter((e) => kept.has(e.id)) : rows);
    const value: Omit<AnalysisReport, 'report' | 'spans' | 'names' | 'marks' | 'checks'> & Record<'report' | 'spans' | 'names' | 'marks' | 'checks', unknown> = {
      report: { ...whole, episodes: { ...episodes, list: keep(list).map((e) => ({ ...e, trips: e.trips.length }) as EpisodeRow) } }, spans: keep(spans), omitted, drawdown: underwater(whole.curve.own),
      checks: analysis.checks, names, marks: Object.fromEntries(input.marks ?? []),
    };
    return { value: tidy(value, ''), rows: all.length - omitted };
  };
  const values: Record<string, (ask: Ask) => unknown> = {
    episode(ask) { need(Number.isSafeInteger(ask.id)); return tidy(analysis.episode(ask.id as number), ''); },
    paths: (ask) => perEpisode(ask.ids, (id) => { const p = analysis.path(id); return p && short(p); }),
    afterPaths: (ask) => perEpisode(ask.ids, (id) => { const p = analysis.afterPath(id); return p && { own: short(p.own), market: short(p.market) }; }),
    priceChart(ask) { need(typeof ask.instrument === 'string'); return tidy(analysis.priceChart(ask.instrument as string), ''); },
    stopLoss(ask) { const { limit } = ask; need(typeof limit === 'number' && limit > 0 && limit <= 1); return tidy(analysis.stopLoss(limit as number, periodOf(ask)), ''); },
  };
  const write = (value: unknown): string => `{"ok":true,"value":${JSON.stringify(value)}}`;
  /** 列太多段、一則太大的：照比例少列幾段再寫一次。 */
  const writeReport = (ask: Ask): string => {
    let episodes = max.episodes;
    for (let tries = 0; ; tries++) {
      const { value, rows } = report(ask, episodes);
      const text = write(value);
      const bytes = Buffer.byteLength(text);
      if (bytes <= max.bytes || tries === 3) return text;
      episodes = Math.floor((rows * max.bytes / bytes) * 0.95);
    }
  };
  return {
    answer(query) {
      try {
        const ask = (typeof query === 'object' && query !== null ? query : {}) as Ask;
        need(ask.kind === 'report' || (typeof ask.kind === 'string' && Object.hasOwn(values, ask.kind)));
        const text = ask.kind === 'report' ? writeReport(ask) : write(values[ask.kind as string]!(ask));
        return Buffer.byteLength(text) > max.bytes ? refused('failed') : text;
      } catch (error) { return refused(error instanceof BadQuery ? 'badQuery' : 'failed'); }
    },
    hasDividend: (account, instrument, day) => analysis.units.some((u) => u.account === account && u.instrument === instrument && u.lots.some((l) => l.dividends.some((d) => d.day === day))),
  };
}
