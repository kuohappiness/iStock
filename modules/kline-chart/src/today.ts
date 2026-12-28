// 今天那一塊（docs/tasks/desktop-layout.md 第 6 段，草稿 P06-C；SDK 的 today.ts）：電腦版 K 線在今天的 K 棒與價格軸之間讓出一塊，
// 今日走勢接上來時像把今天那根 K 棒攤開。這裡只管讓位置、交座標，不認得接上來的是哪個面板；接上、拖離、記住狀態是版面的事。
// - 讓位置：圖（holder）右邊空出那一塊的寬，圖表的價格軸用 CSS 推到最右邊（style.css 的 .kl-docked），所以價格軸只有一條、兩邊共用。
//   沒接的時候什麼都不加，圖和以前一樣。CSS 靠圖表庫的表格結構（每一列第三格是右邊的價格軸），e2e 的 DL-6-1 量得出有沒有推對。
// - 座標：掛一個只拿來「知道圖正在畫這一格」的 primitive，座標變了當場告訴接上來的面板，和 K 棒同一格重畫、不慢一格。
// - 價格範圍：自動貼合時把今天的高低也算進去（fit），看歷史時今天的走勢也不會跑到外面。
// - 橫線：現價線、到價提醒線、十字線的橫線在圖裡只畫到 K 線那一格的右緣，這裡接著畫到價格軸。
import type { AutoscaleInfo, IChartApi, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, MouseEventParams, PriceFormat, Time } from 'lightweight-charts';
import { dayAxis } from '@istock/sdk';
import type { InstrumentId, TodaySlot, TodayView, TradingDay } from '@istock/sdk';

/** 那一塊多寬（💡 照草稿 P06-C 約 K 線面板的 1/4）：最窄 240、最寬 420，K 線面板窄的時候最多 45%。 */
export const dockWidth = (width: number): number => Math.round(Math.min(Math.max(240, Math.min(420, width * 0.26)), width * 0.45));
/** 手動調的寬度：那一塊至少 160，K 線（含價格軸）至少留 260。面板窄（約 470 以下）時最寬到自動算的 45%：上限比自動的小，從自動開始往寬拖會先縮一下。 */
const MANUAL = { min: 160, keep: 260, narrow: 0.45 };
export const sharedWidth = (width: number, share: number): number => {
  const most = Math.max(width - MANUAL.keep, width * MANUAL.narrow);
  return Math.round(Math.min(Math.max(width * share, MANUAL.min), most));
};
/** 落點：K 線右邊約 1/4（至少 160）加上價格軸。 */
const ZONE = { ratio: 0.25, min: 160 };
/** 開盤、收盤離左右兩邊留的空。 */
export const PAD = 10;
/** 圖表庫兩格之間的分隔線高。 */
const SEPARATOR = 1;

/** 分鐘 ↔ 橫座標（兩端各留 PAD；超出盤中的算在兩端）。 */
export function minuteScale(width: number, minutes: number): { xOf(minute: number): number; minuteAt(x: number): number } {
  const span = Math.max(1, width - PAD * 2);
  const clamp = (m: number) => Math.min(Math.max(m, 0), minutes);
  return { xOf: (m) => PAD + (clamp(m) / minutes) * span, minuteAt: (x) => clamp(((x - PAD) / span) * minutes) };
}

/** 價格範圍併進今天的高低；沒有要併的照原本的。 */
export function includeRange(base: AutoscaleInfo | null, range: { high: number; low: number } | undefined): AutoscaleInfo | null {
  if (!range) return base;
  if (!base?.priceRange) return { ...base, priceRange: { minValue: range.low, maxValue: range.high } };
  return { ...base, priceRange: { minValue: Math.min(base.priceRange.minValue, range.low), maxValue: Math.max(base.priceRange.maxValue, range.high) } };
}

/** 接過去的一條橫線（實際價格）。 */
export interface DockLine { price: number; color: string; dash: 'dotted' | 'dashed' }

export interface TodayDeps {
  /** 圖與那一塊的外框（position: relative）。 */
  body: HTMLElement;
  chart: IChartApi;
  candles: ISeriesApi<'Candlestick'>;
  current(): InstrumentId | undefined;
  /** 圖上畫的是哪一檔、最後一根是哪個交易日；換股後新的還沒到是 undefined。 */
  shown(): { instrument: InstrumentId; day: TradingDay | undefined } | undefined;
  /** K 線那一條的價格寫法要重設（priceFormat）。 */
  formatChanged(): void;
  /** 座標變了、接上或拖離（給圖面的圖層）。 */
  changed(view: TodayView | undefined): void;
  /** 接上、拖離之後 K 線變窄變寬：捲到最新，今天那根 K 棒緊接著那一塊。 */
  opened(): void;
  /** 現在的週期要不要接著（dock-modes.ts）；allow 是勾起現在的週期。 */
  fits(): boolean;
  allow(): void;
}

export interface Today {
  readonly slot: TodaySlot<HTMLElement>;
  view(): TodayView | undefined;
  /** 圖換股了：告訴接上來的面板換哪一檔。 */
  instrumentChanged(id: InstrumentId): void;
  /** 週期換好了、勾選改了：要不要接著變了才告訴版面。 */
  fitsChanged(): void;
  setLines(lines: readonly DockLine[]): void;
  /** 別張 K 線同步過來的十字線（這時圖表不回報移動）：橫線接在這個價位；undefined 是收掉。 */
  crosshairAt(price: number | undefined): void;
  /** K 線那一條的價格寫法：接著時順便記下有刻度的價位（橫格線用）；字和平常一樣。 */
  priceFormat(decimals: number): PriceFormat;
  dispose(): void;
}

export function createToday(deps: TodayDeps): Today {
  const { body, chart, candles } = deps;
  const box = document.createElement('div');
  box.className = 'kl-today';
  box.hidden = true;
  const underlay = document.createElement('div');
  underlay.className = 'kl-today-lines';
  underlay.setAttribute('aria-hidden', 'true');
  const rule = (cls: string) => { const e = document.createElement('i'); e.className = cls; underlay.append(e); return e; };
  const volumeRule = rule('kl-today-rule');
  const axisRule = rule('kl-today-rule');
  const cross = rule('kl-today-cross');
  cross.hidden = true;
  const element = document.createElement('div');
  element.className = 'kl-today-guest';
  box.append(underlay, element);
  body.append(box);

  let open = false;
  let width = 0;
  let share: number | undefined;
  let view: TodayView | undefined;
  let key = '';
  let ticks: readonly number[] = [];
  let range: { instrument: InstrumentId; high: number; low: number } | undefined;
  let lines: readonly DockLine[] = [];
  const lineElements: HTMLElement[] = [];
  const viewListeners = new Set<(view: TodayView | undefined) => void>();
  const instrumentListeners = new Set<(id: InstrumentId) => void>();
  const fitsListeners = new Set<() => void>();
  let fitted = deps.fits();

  const placeLines = () => {
    while (lineElements.length < lines.length) lineElements.push(rule('kl-today-line'));
    lineElements.forEach((e, i) => {
      const line = lines[i];
      const y = line && view?.yOf(line.price);
      e.hidden = !line || y === undefined || y < 0 || y > view!.price.height;
      if (e.hidden) return;
      e.style.top = `${Math.round(y!)}px`;
      e.style.borderTop = `1px ${line!.dash} ${line!.color}`;
    });
  };
  const axisWidth = () => chart.priceScale('right').width();
  const compute = (): { key: string; view: TodayView | undefined } => {
    const shown = open ? deps.shown() : undefined;
    if (!shown) return { key: '', view: undefined };
    const price = chart.paneSize(0);
    const volume = chart.paneSize(1);
    if (!price.height || !width) return { key: '', view: undefined };
    const y0 = candles.priceToCoordinate(0);
    const y1 = candles.priceToCoordinate(1);
    const minutes = dayAxis(shown.instrument, shown.day).total;
    const axisTop = price.height + SEPARATOR + volume.height;
    const next = `${shown.instrument},${minutes},${width},${price.height},${volume.height},${chart.timeScale().height()},${axisWidth()},${y0},${y1},${ticks.join()}`;
    if (next === key && view) return { key, view };
    const x = minuteScale(width, minutes);
    return {
      key: next,
      view: {
        instrument: shown.instrument, width, minutes, ...x,
        price: { top: 0, height: price.height },
        volume: { top: price.height + SEPARATOR, height: volume.height },
        axis: { top: axisTop, height: chart.timeScale().height() },
        // 圖上沒有 K 棒時換算不了（y0 是 null）
        yOf: (p) => candles.priceToCoordinate(p) ?? undefined,
        priceAt: (y) => candles.coordinateToPrice(y) ?? undefined,
        ticks: y0 === null ? [] : ticks,
      },
    };
  };
  /** 照圖表現在的樣子算一次座標；變了才告訴別人。 */
  const sync = () => {
    const next = compute();
    if (next.key === key) return;
    key = next.key;
    view = next.view;
    if (view) {
      box.style.right = `${axisWidth()}px`;
      volumeRule.style.top = `${view.volume.top - SEPARATOR}px`;
      axisRule.style.top = `${view.axis.top}px`;
    }
    placeLines();
    for (const fn of [...viewListeners]) fn(view);
    deps.changed(view);
  };

  const views: readonly IPrimitivePaneView[] = [{ zOrder: () => 'normal', renderer: () => ({ draw: sync }) }];
  const primitive: ISeriesPrimitive<Time> = { paneViews: () => views };
  const fitProvider = () => (base: () => AutoscaleInfo | null) => includeRange(base(), range && range.instrument === deps.shown()?.instrument ? range : undefined);
  const refit = () => { if (open) candles.applyOptions({ autoscaleInfoProvider: fitProvider() }); };

  const placeCross = (y: number | undefined) => {
    cross.hidden = !open || !view || y === undefined;
    if (cross.hidden) return;
    cross.style.top = `${Math.round(y!)}px`;
    cross.style.borderTopColor = chart.options().crosshair.horzLine.color;
  };
  const onCrosshair = (param: MouseEventParams<Time>) => {
    placeCross(param.point && ((param.paneIndex ?? 0) > 0 && view ? view.volume.top : 0) + param.point.y);
  };
  const measure = () => {
    const next = !open ? 0 : share === undefined ? dockWidth(body.clientWidth) : sharedWidth(body.clientWidth, share);
    if (next === width) return;
    width = next;
    box.style.width = `${width}px`;
    body.style.setProperty('--kl-dock', `${width}px`);
  };
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (open && body.clientWidth) { measure(); sync(); } }) : undefined;

  const slot: TodaySlot<HTMLElement> = {
    element,
    open(on) {
      if (on === open) return;
      open = on;
      box.hidden = !on;
      body.classList.toggle('kl-docked', on);
      measure();
      deps.formatChanged();
      if (on) {
        refit();
        candles.attachPrimitive(primitive);
        chart.subscribeCrosshairMove(onCrosshair);
        resize?.observe(body);
      } else {
        range = undefined;
        candles.applyOptions({ autoscaleInfoProvider: undefined as never });
        candles.detachPrimitive(primitive);
        chart.unsubscribeCrosshairMove(onCrosshair);
        cross.hidden = true;
        resize?.disconnect();
        sync();
      }
      deps.opened();
    },
    zone() {
      const r = body.getBoundingClientRect();
      if (!r.width || !r.height) return undefined;
      const reach = axisWidth() + (open ? width : Math.max(ZONE.min, r.width * ZONE.ratio));
      return { left: Math.max(r.left, r.right - reach), top: r.top, right: r.right, bottom: r.bottom };
    },
    share: () => (open && body.clientWidth ? width / body.clientWidth : undefined),
    setShare(next) {
      share = next;
      if (open && body.clientWidth) { measure(); sync(); }
    },
    fits: () => fitted,
    onFits: (fn) => { fitsListeners.add(fn); return () => { fitsListeners.delete(fn); }; },
    allow: () => deps.allow(),
    scale: {
      instrument: () => deps.current(),
      onInstrument: (fn) => { instrumentListeners.add(fn); return () => { instrumentListeners.delete(fn); }; },
      view: () => (view && view.instrument === deps.current() ? view : undefined),
      onChange: (fn) => { viewListeners.add(fn); return () => { viewListeners.delete(fn); }; },
      fit(next) {
        if (next?.instrument === range?.instrument && next?.high === range?.high && next?.low === range?.low) return;
        range = next && { ...next };
        refit();
      },
    },
  };
  return {
    slot,
    view: slot.scale.view,
    instrumentChanged(id) {
      sync();
      for (const fn of [...instrumentListeners]) fn(id);
    },
    fitsChanged() {
      const next = deps.fits();
      if (next === fitted) return;
      fitted = next;
      for (const fn of [...fitsListeners]) fn();
    },
    priceFormat(decimals) {
      const minMove = 1 / 10 ** decimals;
      if (!open) return { type: 'price', precision: decimals, minMove };
      // 圖表庫沒有給讀刻度的地方，只在寫刻度的字時把價位交出來
      const formatter = (price: number) => price.toFixed(decimals);
      return { type: 'custom', minMove, formatter, tickmarksFormatter: (prices) => { ticks = prices; return prices.map(formatter); } };
    },
    crosshairAt(price) {
      const y = price === undefined ? undefined : view?.yOf(price);
      // 停在沒有 K 棒的那天時用前一根的收盤，那一根可能在畫面外、價位也在範圍外：不畫（圖表自己的橫線也看不到）
      placeCross(y !== undefined && y >= 0 && y <= view!.price.height ? y : undefined);
    },
    setLines(next) { lines = next; if (open) placeLines(); },
    dispose() {
      resize?.disconnect();
      viewListeners.clear();
      instrumentListeners.clear();
      fitsListeners.clear();
      box.remove();
    },
  };
}
