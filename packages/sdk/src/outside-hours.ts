// 有盤外時段的市場（美股）在夜盤、盤前時，個股頁寫的「正規盤當天的漲跌」是上一個正規盤的（docs/tasks/us-stocks.md 第 1 段第 3 點）：
// 報價裡只有上一個正規盤的收盤（參考價），再前一個收盤要看日 K。報價面板與電腦版 K 線的標題列共用。
import { marketDays, parseInstrumentId } from '@istock/model';
import type { Bar, InstrumentId } from '@istock/model';
import type { DeviceData, Quote } from './index.ts';

type Known = Pick<Quote, 'instrument' | 'tradingDay' | 'referencePrice'>;

/**
 * 上一個正規盤的再前一個收盤：日 K 要剛好是今天之前連著的兩個交易日，而且最後一根的收盤就是參考價；
 * 少一天、參考價調過（分割、除息）的不猜，是 undefined。bars 照日期排，可以含今天的。
 */
export function closeBeforeLast(q: Known, bars: readonly Pick<Bar, 'tradingDay' | 'close'>[]): number | undefined {
  const day = q.tradingDay;
  if (day === undefined) return undefined;
  const at = bars.findLastIndex((b) => b.tradingDay < day);
  const last = bars[at], before = bars[at - 1];
  if (!last || !before || last.close !== q.referencePrice) return undefined;
  const days = marketDays(parseInstrumentId(q.instrument).venue);
  return last.tradingDay === days.previous(day) && before.tradingDay === days.previous(last.tradingDay) ? before.close : undefined;
}

export interface BeforeLast {
  /** 現在知道的；需要而手上沒有時去拿日 K（一檔一個交易日一次），拿到了叫 onReady。 */
  of(q: Quote | undefined): number | undefined;
  dispose(): void;
}

export function createBeforeLast(data: Pick<DeviceData, 'series' | 'onStale'>, onReady: () => void): BeforeLast {
  let asked = '';
  let bars: readonly Bar[] = [];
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
        bars = [];
        void data.series(q.instrument, '1d', false).then((r) => {
          if (disposed || asked !== mine) return;
          bars = r.bars;
          onReady();
        }, () => { /* 拿不到就不寫漲跌，下次連上再拿 */ });
      }
      return closeBeforeLast(q, bars);
    },
    dispose() { disposed = true; offStale(); },
  };
}
