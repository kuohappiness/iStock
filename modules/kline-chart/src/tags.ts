// K 線圖右邊價格軸上的標籤（手機；電腦版第 4 段起電腦版也用；docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁的 K 線圖）：
// - 現價：黑底、漲跌色的細框與粗體數字，加一條同色的點狀橫線橫過圖（圖表自己的現價標籤與現價線關掉，改用這個）。
// - 等待中的到價提醒：一條重點色的虛線，價格用重點色的細框標在右邊的價格軸上；點了打開那一條的設定視窗。
// - 點右軸的其他地方：用那個位置的價格設提醒（打開設提醒的視窗，價位先填好）。
// - 觸發過的提醒（最近 7 天的紀錄）：那一根 K 棒上方一個重點色的小鈴鐺（哪一根由 bells.ts 算）。
// 標籤是疊在圖上的 HTML（圖表的標籤只能整塊塗滿顏色）；位置跟著價格軸的比例，資料、縮放、捲動變了就在下一個畫面重放。
import { LineStyle } from 'lightweight-charts';
import type { IChartApi, IPriceLine, ISeriesApi, UTCTimestamp } from 'lightweight-charts';
import { chartTime, formatPrice, shownLevel } from '@istock/sdk';
import type { Bar, InstrumentId, PanelContext } from '@istock/sdk';
import { bellBars } from './bells.ts';

export interface PriceTagsDeps {
  context: PanelContext<HTMLElement>;
  holder: HTMLElement;
  chart: IChartApi;
  candles: ISeriesApi<'Candlestick'>;
  current(): InstrumentId | undefined;
  /** 圖上這一檔、這個週期的 K 棒（照時間排好）。 */
  bars(): readonly Bar[];
  decimals(): number;
  /** 重點色（主題的 --accent）。 */
  accent(): string;
  /** 一根 K 棒在圖上的時間（電腦版的週 K、月 K 放在週一、1 號；沒給照 chartTime）。 */
  time?(start: Bar['start'], id: InstrumentId): number;
}

export function createPriceTags(deps: PriceTagsDeps): { update(): void; dispose(): void } {
  const { context, holder, chart, candles } = deps;
  const layer = document.createElement('div');
  layer.className = 'kl-tags';
  holder.append(layer);
  const lastTag = document.createElement('button');
  lastTag.type = 'button';
  lastTag.className = 'kl-tag kl-tag-last num';
  layer.append(lastTag);
  const lines = new Map<string, { line: IPriceLine; tag: HTMLButtonElement; level: number }>();
  // 現價的點狀橫線和標籤同色（漲跌對參考價，不是最後一根 K 棒的紅綠）：顏色從標籤算好的樣式拿，不寫死
  let lastLine: IPriceLine | undefined;
  /** 上次交給現價線的價格與顏色。 */
  let lastLineSet: { price: number; color: string } = { price: Number.NaN, color: '' };
  const bells: HTMLElement[] = [];
  let frame = 0;

  const scale = () => 10 ** deps.decimals();
  const place = (tag: HTMLElement, price: number) => {
    const y = candles.priceToCoordinate(price / scale());
    const height = chart.paneSize(0).height;
    const off = y === null || y < 0 || y > height;
    tag.hidden = off;
    if (off) return;
    tag.style.top = `${Math.round(y - 9)}px`;
    tag.style.width = `${Math.max(36, chart.priceScale('right').width())}px`;
  };
  const draw = () => {
    frame = 0;
    const id = deps.current();
    const d = deps.decimals();
    const q = id ? context.data.quote(id) : undefined;
    // 等待中的提醒（這一檔、啟用、今天的價位算得出來）
    const want = new Map(id ? context.alerts.list().filter((a) => a.instrument === id && a.enabled && a.level !== undefined).map((a) => [a.id, shownLevel(a.condition, a.level!)]) : []);
    for (const [alertId, x] of lines) {
      if (want.get(alertId) === x.level) continue;
      candles.removePriceLine(x.line);
      x.tag.remove();
      lines.delete(alertId);
    }
    for (const [alertId, level] of want) {
      if (lines.has(alertId)) continue;
      const line = candles.createPriceLine({ price: level / scale(), color: deps.accent(), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false, lineVisible: true });
      const tag = document.createElement('button');
      tag.type = 'button';
      tag.className = 'kl-tag kl-tag-alert num';
      tag.textContent = formatPrice(level, d);
      tag.setAttribute('aria-label', `到價提醒 ${tag.textContent}，點了修改`);
      tag.addEventListener('click', (e) => { e.stopPropagation(); const cur = deps.current(); if (cur) context.alerts.openEditor(cur, alertId); });
      layer.append(tag);
      lines.set(alertId, { line, tag, level });
    }
    for (const x of lines.values()) place(x.tag, x.level);
    // 現價
    const last = q?.last;
    lastTag.hidden = last === undefined;
    if (last !== undefined) {
      lastTag.textContent = formatPrice(last, d);
      lastTag.setAttribute('aria-label', `現價 ${lastTag.textContent}，點了用這個價位設提醒`);
      const ref = q?.referencePrice;
      lastTag.dataset.dir = ref === undefined || last === ref ? 'flat' : last > ref ? 'up' : 'down';
      place(lastTag, last);
      const line = { price: last / scale(), color: getComputedStyle(lastTag).color };
      // 價格與顏色沒變就不交給圖表（每次交都會讓圖表整個重畫；盤中每筆成交都會叫到這裡）
      if (lastLine && (lastLineSet.price !== line.price || lastLineSet.color !== line.color)) lastLine.applyOptions(line);
      else if (!lastLine) lastLine = candles.createPriceLine({ ...line, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, lineVisible: true });
      lastLineSet = line;
    } else if (lastLine) {
      candles.removePriceLine(lastLine);
      lastLine = undefined;
      lastLineSet = { price: Number.NaN, color: '' };
    }
    drawBells(id);
  };
  /** 觸發過的提醒的鈴鐺：一根 K 棒一個，放在最高價上方；捲出圖外的藏起來。 */
  const drawBells = (id: InstrumentId | undefined) => {
    const bars = deps.bars();
    const at = id ? bellBars(context.alerts.events(), id, bars) : [];
    while (bells.length < at.length) {
      const bell = document.createElement('span');
      bell.className = 'kl-bell';
      bell.setAttribute('aria-hidden', 'true');
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      const body = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      body.setAttribute('d', 'M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z');
      const clapper = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      clapper.setAttribute('d', 'M10 21a2 2 0 0 0 4 0');
      svg.append(body, clapper);
      bell.append(svg);
      layer.append(bell);
      bells.push(bell);
    }
    const width = chart.paneSize(0).width;
    bells.forEach((bell, i) => {
      const bar = i < at.length ? bars[at[i]!] : undefined;
      const x = bar && id ? chart.timeScale().timeToCoordinate((deps.time ?? chartTime)(bar.start, id) as UTCTimestamp) : null;
      const y = bar ? candles.priceToCoordinate(bar.high / scale()) : null;
      bell.hidden = x === null || y === null || x < 0 || x > width || y < 12 || y > chart.paneSize(0).height;
      if (bell.hidden) return;
      bell.style.left = `${Math.round(x! - 5)}px`;
      bell.style.top = `${Math.round(y! - 14)}px`;
    });
  };
  const update = () => { if (!frame) frame = requestAnimationFrame(draw); };

  lastTag.addEventListener('click', (e) => {
    e.stopPropagation();
    const id = deps.current();
    const last = id ? context.data.quote(id)?.last : undefined;
    if (id) context.alerts.openEditor(id, undefined, last);
  });
  // 點右軸：用那個位置的價格設提醒。電腦版可以拖右軸縮放價格，拖完放開也會有 click：按下到放開移動超過 4 px 的不算點
  let down: { x: number; y: number } | undefined;
  const onDown = (e: PointerEvent) => { down = { x: e.clientX, y: e.clientY }; };
  const onAxis = (e: MouseEvent) => {
    const id = deps.current();
    if (!id) return;
    const moved = down !== undefined && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
    down = undefined;
    if (moved) return;
    const box = holder.getBoundingClientRect();
    const axis = chart.priceScale('right').width();
    const x = e.clientX - box.left, y = e.clientY - box.top;
    if (x < box.width - axis || y > chart.paneSize(0).height) return;
    const price = candles.coordinateToPrice(y);
    if (price === null) return;
    context.alerts.openEditor(id, undefined, Math.round(price * scale()));
  };
  holder.addEventListener('pointerdown', onDown, true);
  // 圖上拖完、滾輪、雙擊之後價格與高度的對應可能變了（價格軸雖然不能拖，保險起見）：下一個畫面重放標籤
  for (const type of ['pointerup', 'wheel', 'dblclick'] as const) holder.addEventListener(type, update, { passive: true });
  holder.addEventListener('click', onAxis);
  const offAlerts = context.alerts.onChange(update);
  const onRange = () => update();
  chart.timeScale().subscribeVisibleLogicalRangeChange(onRange);
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : undefined;
  resize?.observe(holder);
  return {
    update,
    dispose: () => {
      offAlerts();
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange);
      resize?.disconnect();
      holder.removeEventListener('pointerdown', onDown, true);
      for (const type of ['pointerup', 'wheel', 'dblclick'] as const) holder.removeEventListener(type, update);
      holder.removeEventListener('click', onAxis);
      cancelAnimationFrame(frame);
      layer.remove();
    },
  };
}
