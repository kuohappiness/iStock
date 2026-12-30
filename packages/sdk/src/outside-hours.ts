// 有盤外時段的市場（美股）在夜盤、盤前時，個股頁寫的「正規盤當天的漲跌」是上一個正規盤的（docs/tasks/us-stocks.md 第 1 段第 3 點）：
// 報價裡只有上一個正規盤的收盤（參考價），漲跌要看最近兩根日 K。報價面板與電腦版 K 線的標題列共用。
import { marketDays, parseInstrumentId } from '@istock/model';
import type { Bar, CorporateAction, DailyHistory, InstrumentId } from '@istock/model';
import { change } from './display.ts';
import type { Change } from './display.ts';
import type { DeviceData, Quote, SeriesResult } from './index.ts';

type Known = Pick<Quote, 'instrument' | 'tradingDay' | 'referencePrice'>;

/**
 * 💡 歷史來源的收盤和參考價差多少以內還是同一個價（0.5%）：參考價在開盤前是最後一筆的價，歷史來源給的是收盤集合競價的，常差幾分錢。
 * 只用來看今天有沒有分割（至少差 5% 以上）；漲跌不從參考價算，參考價扣過配息也不會寫錯。
 */
const SAME_CLOSE = 0.005;
/** 沒有歷史來源的，不知道上一天有沒有分割：漲跌這麼多就不寫（轉接器也用 15% 分）。 */
const MAYBE_SPLIT = 0.15;

/**
 * 上一個正規盤那天的漲跌：最近兩根日 K 的收盤相比。bars 照日期排，可以含今天的；不確定的不猜，是 undefined：
 * - 兩根要剛好是今天之前連著的兩個交易日。
 * - 兩根都是歷史來源的（history.through 到得了最後一根）：最後一根的收盤和參考價差一點點可以；那天分割的不寫，配息的照寫（漲跌不扣配息）。
 * - 都不是的：最後一根的收盤要剛好是參考價。只有一根是的（來源不同，收盤的算法不一樣；history.gap 是它缺了前一根）不寫。
 */
export function lastSessionChange(q: Known, bars: readonly Pick<Bar, 'tradingDay' | 'close'>[], history: DailyHistory = {}, actions: readonly Pick<CorporateAction, 'tradingDay' | 'kind'>[] = []): Change | undefined {
  const { tradingDay: day, referencePrice } = q;
  if (day === undefined || referencePrice === undefined) return undefined;
  const at = bars.findLastIndex((b) => b.tradingDay < day);
  const last = bars[at], before = bars[at - 1];
  if (!last || !before) return undefined;
  const days = marketDays(parseInstrumentId(q.instrument).venue);
  if (last.tradingDay !== days.previous(day) || before.tradingDay !== days.previous(last.tradingDay)) return undefined;
  const moved = change(last.close, before.close);
  if (!moved) return undefined;
  const { through, gap } = history;
  if (through !== undefined && through >= last.tradingDay && !gap) {
    const split = actions.some((a) => a.tradingDay === last.tradingDay && a.kind === 'split');
    return !split && Math.abs(last.close / referencePrice - 1) <= SAME_CLOSE ? moved : undefined;
  }
  if (through !== undefined && through >= before.tradingDay) return undefined;
  return last.close === referencePrice && Math.abs(moved.pct) < MAYBE_SPLIT * 100 ? moved : undefined;
}

export interface LastSession {
  /** 現在知道的；需要而手上沒有時去拿日 K（一檔一個交易日一次），拿到了叫 onReady。 */
  of(q: Quote | undefined): Change | undefined;
  dispose(): void;
}

export function createLastSession(data: Pick<DeviceData, 'series' | 'actions' | 'onStale'>, onReady: () => void): LastSession {
  let asked = '';
  let got: { daily: SeriesResult; actions: readonly CorporateAction[] } | undefined;
  let disposed = false;
  const key = (id: InstrumentId, day: string | undefined) => `${id}|${day ?? ''}`;
  // 沒拿到的、連上之後可能補過的重拿
  const offStale = data.onStale(() => { asked = ''; });
  return {
    of(q) {
      if (!q?.outside || q.outside.regularLast !== undefined || q.tradingDay === undefined || q.cached) return undefined;
      const mine = key(q.instrument, q.tradingDay);
      if (asked !== mine) {
        asked = mine;
        got = undefined;
        // 事件和日 K 是一起拿的，不多問伺服器
        void Promise.all([data.series(q.instrument, '1d', false), data.actions(q.instrument)]).then(([daily, actions]) => {
          if (disposed || asked !== mine) return;
          got = { daily, actions };
          onReady();
        }, () => { /* 拿不到就不寫漲跌，下次連上再拿 */ });
      }
      return got && lastSessionChange(q, got.daily.bars, got.daily.history, got.actions);
    },
    dispose() { disposed = true; offStale(); },
  };
}
