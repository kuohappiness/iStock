// 勝率、習慣兩頁共用：只算「交易」、分批把每一段的走勢拿回來、一段的提示。
import type { AnalysisKind, AnalysisQueries, AnalysisQueryReject, EpisodeRow } from '@istock/sdk';
import { ANALYSIS_MAX_PATHS } from '@istock/sdk';
import { longDay, pct } from '../core.ts';
import { gain, h } from '../dom.ts';
import type { Env } from '../env.ts';
import { row } from '../plot.ts';

/** 這兩頁固定只算「交易」；看的是「全部」時寫出來，免得和上面的總損益對不起來。 */
export const onlyTrades = (env: Env): string => (env.picked.selection === 'all' ? '只算「交易」，不含長期持有。' : '');
export const none = (env: Env): HTMLElement => h('p', { class: 'ta-empty' }, `${env.period === 'all' ? '' : '這段期間'}還沒有整段賣光的交易。`);
export const crowded = (count: number, most: number, what: string): Node | undefined => (count > most ? h('p', { class: 'ta-unit' }, `段數太多，圖上只畫最近的 ${most.toLocaleString('en-US')} ${what}；其他的數字照全部的算。`) : undefined);

type PathKind = Extract<AnalysisKind, 'paths' | 'afterPaths'>;
/** 分好幾次問，全部到齊才給；有一份沒查成就寫原因。段的 id 只在同一份裡有效，換了新的還沒拿到時先等。 */
export function collect<K extends PathKind>(env: Env, kind: K, list: readonly EpisodeRow[]): { value?: AnalysisQueries[K]['value']; error?: AnalysisQueryReject } {
  if (!env.fresh) return {};
  const all: AnalysisQueries[K]['value'] = {};
  let ready = true;
  for (let i = 0; i < list.length; i += ANALYSIS_MAX_PATHS) {
    const got = env.store.get(kind, { ids: list.slice(i, i + ANALYSIS_MAX_PATHS).map((e) => e.id) } as AnalysisQueries[K]['ask']);
    if (got.error) return { error: got.error };
    if (got.value) Object.assign(all, got.value); else ready = false;
  }
  return ready ? { value: all } : {};
}
export const episodeRows = (env: Env, e: EpisodeRow): (Node | string)[] => {
  const { words } = env;
  return [
    h('strong', {}, env.name(e.instrument)), `${longDay(e.open)}～${longDay(e.close)}　${e.calendarDays ? `${e.calendarDays} 天` : '當天'}`,
    row('報酬率', pct(e.rate)), h('div', { class: 'ta-point-row' }, '損益', h('b', {}, gain(e.pnl, words.gain(e.pnl), words.masked()))), row('最多投入', words.money(e.invested)),
  ];
};
