// 期貨近月的換月（docs/tasks/taifex-futures.md 第 5 段）：K 棒照換月的價差調平過（資料中心調好的），這裡在換月那一根畫一條細線，
// 十字線指到那一根時寫調了多少點；沒有價差、沒調的那一次畫虛線、寫出來。前半是純計算（Node 也載得了），createRollLines 才碰圖表。
import { formatPrice, periodKey } from '@istock/sdk';
import type { Bar, ChartInterval, ContinuousRoll, Micros } from '@istock/sdk';
import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, Time } from 'lightweight-charts';

/** 換月的那一根。spread 是新的月份減舊的（整數價格），null 是沒有價差、沒調。 */
export interface RollMark { start: Micros; spread: number | null }

/**
 * 每一次換月落在圖上的哪一根：分 K、日 K 是新的月份的第一根；週 K、月 K 是那一天所在的那一根。
 * 比圖上第一根早的、圖上還沒有的不算；一根裡有兩次以上的（不會有：一個月一次）留最後一次。
 */
export function rollMarks(bars: readonly Bar[], rolls: readonly ContinuousRoll[], interval: ChartInterval): RollMark[] {
  const unit = interval === '1w' ? 'w' : interval === '1mo' ? 'mo' : undefined;
  const out: RollMark[] = [];
  const first = bars[0];
  if (!first) return out;
  let i = 0;
  for (const { tradingDay, spread } of [...rolls].sort((a, b) => (a.tradingDay < b.tradingDay ? -1 : 1))) {
    while (i < bars.length && bars[i]!.tradingDay < tradingDay) i++;
    let at = i;
    if (unit && i > 0 && periodKey(bars[i - 1]!.tradingDay, unit) === periodKey(tradingDay, unit)) at = i - 1;
    else if (i === 0 && first.tradingDay > tradingDay) continue;
    const bar = bars[at];
    if (!bar) continue;
    if (out.at(-1)?.start === bar.start) out.pop();
    out.push({ start: bar.start, spread });
  }
  return out;
}

/** 調了多少：+70 點、−15 點；沒有價差的寫沒調。 */
export function rollText(mark: Pick<RollMark, 'spread'>, decimals: number): string {
  if (mark.spread === null) return '缺價差，沒調';
  const sign = mark.spread > 0 ? '+' : mark.spread < 0 ? '−' : '';
  return `${sign}${formatPrice(Math.abs(mark.spread), decimals)} 點`;
}

export interface RollLines {
  /** 換一組線（time 是圖上的時間）；沒有就都拿掉。 */
  set(lines: readonly { time: Time; missing: boolean }[]): void;
  dispose(): void;
}

interface BitmapScope { context: CanvasRenderingContext2D; bitmapSize: { width: number; height: number }; horizontalPixelRatio: number }

/** 換月的細線：畫在 K 棒後面，從上到下一個點寬；沒調的是虛線、比較明顯。沒有換月的商品不掛東西到圖上。 */
export function createRollLines(chart: IChartApi, series: ISeriesApi<'Candlestick'>, color: () => string): RollLines {
  let lines: readonly { time: Time; missing: boolean }[] = [];
  let requestUpdate: (() => void) | undefined;
  let attached = false;
  const renderer: IPrimitivePaneRenderer = {
    draw(target) {
      (target as unknown as { useBitmapCoordinateSpace(f: (scope: BitmapScope) => void): void }).useBitmapCoordinateSpace(({ context, bitmapSize, horizontalPixelRatio }) => {
        const width = Math.max(1, Math.floor(horizontalPixelRatio));
        context.save();
        context.lineWidth = width;
        context.strokeStyle = color();
        for (const { time, missing } of lines) {
          const x = chart.timeScale().timeToCoordinate(time);
          if (x === null) continue;
          const px = Math.round(x * horizontalPixelRatio) + (width % 2 ? 0.5 : 0);
          if (px < 0 || px > bitmapSize.width) continue;
          context.globalAlpha = missing ? 0.8 : 0.35;
          context.setLineDash(missing ? [4 * horizontalPixelRatio, 4 * horizontalPixelRatio] : []);
          context.beginPath();
          context.moveTo(px, 0);
          context.lineTo(px, bitmapSize.height);
          context.stroke();
        }
        context.restore();
      });
    },
  };
  const views: readonly IPrimitivePaneView[] = [{ zOrder: () => 'bottom', renderer: () => renderer }];
  const primitive: ISeriesPrimitive<Time> = {
    attached(param) { requestUpdate = param.requestUpdate; },
    detached() { requestUpdate = undefined; },
    paneViews: () => views,
  };
  const attach = (on: boolean) => {
    if (on === attached) return;
    attached = on;
    if (on) series.attachPrimitive(primitive);
    else series.detachPrimitive(primitive);
  };
  return {
    set(next) {
      if (!next.length && !lines.length) return;
      lines = next;
      attach(next.length > 0);
      requestUpdate?.();
    },
    dispose() { attach(false); },
  };
}
