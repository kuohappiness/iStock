// K 線圖右邊價格軸上的標籤（手機；電腦版第 4 段起電腦版也用；docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁的 K 線圖）：
// - 現價：黑底、漲跌色的細框與粗體數字，加一條同色的點狀橫線橫過圖（圖表自己的現價標籤與現價線關掉，改用這個）。
// - 等待中的到價提醒：一條重點色的虛線，價格用重點色的細框標在右邊的價格軸上；點了打開那一條的設定視窗。
//   貼著價格軸左邊一個小鈴鐺，點了收起或畫出那一條線（兩版都有；手機預設收起、電腦版預設畫出來，✅ 使用者 2026-12-17）。
//   電腦版收起的清單幾張 K 線共用一份（hiddenStore），和手機記的分開。
// - 電腦版點右軸的其他地方：用那個位置的價格設提醒（打開設提醒的視窗，價位先填好）。
// - 觸發過的提醒（最近 7 天的紀錄）：那一根 K 棒上方一個重點色的小鈴鐺（哪一根由 bells.ts 算）。
// 標籤是疊在圖上的 HTML（圖表的標籤只能整塊塗滿顏色）；位置跟著價格軸的比例，資料、縮放、捲動變了就在下一個畫面重放。
// 手機（草稿 P10，使用者 2026-12-15）：平常圖上不畫橫線，要看時再點出來：
// - 現價只留右邊的價格框，點一下畫出（再點收起）點狀橫線；設提醒改由標題列的鈴鐺＋，點右軸不設。
// - 等待中的提醒的小鈴鐺是空心的（線預設收起）：點了畫出那一條虛線、鈴鐺變實心、右邊價格軸出現提醒價，再點鈴鐺收起。
// - 線點開後換股、換週期都保持開著，這台裝置記住（localStorage）。
// - 畫面上看得到的這一段，最高那根 K 棒上方寫最高價、最低那根下方寫最低價（草稿 P10 第 8 項，和右軸一樣的字、不畫線）；
//   拖、縮放、新的一根都跟著重算；靠邊時字往內收，不被價格軸切掉。
import { LineStyle } from 'lightweight-charts';
import type { IChartApi, IPriceLine, ISeriesApi, UTCTimestamp } from 'lightweight-charts';
import { changeBase, chartTime, formatPrice, shownLevel } from '@istock/sdk';
import type { Bar, InstrumentId, PanelContext } from '@istock/sdk';
import { bellBars } from './bells.ts';
import type { DockLine } from './today.ts';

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
  /** 畫在圖上的橫線（現價、提醒）：今天那一塊接著畫到價格軸（today.ts）。每次重放標籤都叫。 */
  extend?(lines: readonly DockLine[]): void;
}

const SHOWN = 'istock.kl.shown-lines';
/** 電腦版的提醒線預設畫出來，記的是收起來的那幾條（和手機分開記；✅ 使用者 2026-12-17）。 */
const HIDDEN = 'istock.kl.hidden-lines';
const readHidden = (): string[] => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(HIDDEN) ?? 'null');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
};
/** 電腦版幾張 K 線共用一份收起的清單：一張改了，別張跟著重畫，也不會各存各的互相蓋掉。 */
const hiddenStore = (() => {
  let list: string[] | undefined;
  const subs = new Set<() => void>();
  return {
    get: (): string[] => (list ??= readHidden()),
    set(next: string[]): void {
      list = next;
      try { localStorage.setItem(HIDDEN, JSON.stringify(next)); } catch { /* 存不了也照常 */ }
      for (const f of subs) f();
    },
    subscribe(f: () => void): () => void { subs.add(f); return () => { subs.delete(f); }; },
  };
})();
interface Shown { last: boolean; alerts: string[] }
const readShown = (): Shown => {
  try {
    const v = JSON.parse(localStorage.getItem(SHOWN) ?? 'null') as Partial<Shown> | null;
    return { last: v?.last === true, alerts: Array.isArray(v?.alerts) ? v.alerts.filter((x): x is string => typeof x === 'string') : [] };
  } catch { return { last: false, alerts: [] }; }
};
const BELL_PATHS = ['M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z', 'M10 21a2 2 0 0 0 4 0'];
const bellSvg = () => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of BELL_PATHS) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
};

export function createPriceTags(deps: PriceTagsDeps): { update(): void; dispose(): void } {
  const { context, holder, chart, candles } = deps;
  /** 手機：現價線平常不畫，點現價框才畫出來；提醒線兩版都點小鈴鐺開關。 */
  const toggle = context.layout === 'phone';
  const shown = toggle ? readShown() : { last: true, alerts: [] };
  const saveShown = () => { try { localStorage.setItem(SHOWN, JSON.stringify(shown)); } catch { /* 存不了也照常 */ } };
  /** 提醒的線兩版都是點鈴鐺開關；手機預設收起、電腦版預設畫出來。 */
  const alertShown = (id: string) => (toggle ? shown.alerts.includes(id) : !hiddenStore.get().includes(id));
  const flipAlert = (id: string) => {
    if (!toggle) {
      const list = hiddenStore.get();
      hiddenStore.set(list.includes(id) ? list.filter((a) => a !== id) : [...list, id]);
      return;
    }
    const i = shown.alerts.indexOf(id);
    if (i >= 0) shown.alerts.splice(i, 1); else shown.alerts.push(id);
    saveShown();
  };
  const layer = document.createElement('div');
  layer.className = 'kl-tags';
  holder.append(layer);
  const lastTag = document.createElement('button');
  lastTag.type = 'button';
  lastTag.className = 'kl-tag kl-tag-last num';
  layer.append(lastTag);
  if (toggle) lastTag.setAttribute('aria-pressed', String(shown.last));
  /** decimals：畫的時候幾位小數；商品清單晚到、位數變了就重做（價位的實際價格與文字都不一樣）。 */
  const lines = new Map<string, { line: IPriceLine | undefined; tag: HTMLButtonElement; level: number; decimals: number; bell?: HTMLButtonElement }>();
  // 現價的點狀橫線和標籤同色（漲跌對參考價，不是最後一根 K 棒的紅綠）：顏色從標籤算好的樣式拿，不寫死
  let lastLine: IPriceLine | undefined;
  /** 上次交給現價線的價格與顏色。 */
  let lastLineSet: { price: number; color: string } = { price: Number.NaN, color: '' };
  const bells: HTMLElement[] = [];
  const extreme = (cls: string) => {
    const e = document.createElement('span');
    e.className = `kl-hl ${cls} num`;
    e.setAttribute('aria-hidden', 'true');
    e.hidden = true;
    layer.append(e);
    return e;
  };
  const hiMark = toggle ? extreme('kl-hl-high') : undefined;
  const loMark = toggle ? extreme('kl-hl-low') : undefined;
  /** 每個標記上次量的字與大小：字沒變就不再量（量寬高會讓瀏覽器馬上排版，這段每筆成交、拖的每一格都會跑）。 */
  const measured = new Map<HTMLElement, { text: string; font: string; w: number; h: number }>();
  /** 看得到的這一段的最高、最低：標在那一根旁邊。只走看得到的那幾十根（candles.data() 會整串複製一份）。 */
  const drawExtremes = () => {
    if (!hiMark || !loMark) return;
    const range = chart.timeScale().getVisibleLogicalRange();
    hiMark.hidden = loMark.hidden = true;
    if (!range) return;
    const from = Math.max(0, Math.ceil(range.from)), to = Math.floor(range.to);
    let hi: { i: number; v: number } | undefined, lo: { i: number; v: number } | undefined;
    for (let i = from; i <= to; i++) {
      const b = candles.dataByIndex(i) as { high?: number; low?: number } | null;
      if (!b) { if (i > from) break; continue; }
      if (b.high === undefined || b.low === undefined) continue;
      if (!hi || b.high > hi.v) hi = { i, v: b.high };
      if (!lo || b.low < lo.v) lo = { i, v: b.low };
    }
    if (!hi || !lo) return;
    const width = chart.paneSize(0).width, height = chart.paneSize(0).height;
    // 字和右邊價格軸一樣（圖表的字型與字級）；最高價寫在那根 K 棒上方、最低價寫在下方，置中對齊那根 K 棒，碰到邊就往內收
    const fontSize = `${chart.options().layout.fontSize}px`;
    const put = (mark: HTMLElement, i: number, price: number, below: boolean) => {
      const x = chart.timeScale().logicalToCoordinate(i as never);
      const y = candles.priceToCoordinate(price);
      if (x === null || y === null || y < 0 || y > height) return;
      const text = formatPrice(Math.round(price * scale()), deps.decimals());
      mark.hidden = false;
      let m = measured.get(mark);
      if (!m || m.text !== text || m.font !== fontSize) {
        mark.textContent = text;
        mark.style.fontSize = fontSize;
        m = { text, font: fontSize, w: mark.offsetWidth, h: mark.offsetHeight };
        // 藏在沒顯示的分頁裡量到 0：不記，下次再量
        if (m.w > 0) measured.set(mark, m);
      }
      mark.style.left = `${Math.round(Math.min(Math.max(0, x - m.w / 2), width - m.w))}px`;
      mark.style.top = `${Math.round(below ? Math.min(y + 2, height - m.h) : Math.max(0, y - m.h - 2))}px`;
    };
    put(hiMark, hi.i, hi.v, false);
    put(loMark, lo.i, lo.v, true);
  };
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
  /** 提醒的小鈴鐺：那個價位的高度、貼著價格軸左邊（線畫出來時鈴鐺變實心；改提醒點右邊軸上的價位框）。 */
  const placeBell = (bell: HTMLElement, level: number) => {
    const y = candles.priceToCoordinate(level / scale());
    const height = chart.paneSize(0).height;
    const off = y === null || y < 0 || y > height;
    bell.hidden = off;
    if (off) return;
    bell.style.top = `${Math.round(y - 11)}px`;
    bell.style.right = `${chart.priceScale('right').width()}px`;
  };
  const draw = () => {
    frame = 0;
    const id = deps.current();
    const d = deps.decimals();
    const q = id ? context.data.quote(id) : undefined;
    // 等待中的提醒（這一檔、啟用、今天的價位算得出來）
    const want = new Map(id ? context.alerts.list().filter((a) => a.instrument === id && a.enabled && a.level !== undefined).map((a) => [a.id, shownLevel(a.condition, a.level!)]) : []);
    for (const [alertId, x] of lines) {
      if (want.get(alertId) === x.level && x.decimals === d && !!x.line === alertShown(alertId)) continue;
      if (x.line) candles.removePriceLine(x.line);
      x.tag.remove();
      x.bell?.remove();
      lines.delete(alertId);
    }
    for (const [alertId, level] of want) {
      if (lines.has(alertId)) continue;
      const on = alertShown(alertId);
      const line = on ? candles.createPriceLine({ price: level / scale(), color: deps.accent(), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false, lineVisible: true }) : undefined;
      const tag = document.createElement('button');
      tag.type = 'button';
      tag.className = 'kl-tag kl-tag-alert num';
      tag.textContent = formatPrice(level, d);
      tag.setAttribute('aria-label', `到價提醒 ${tag.textContent}，點了修改`);
      tag.addEventListener('click', (e) => { e.stopPropagation(); const cur = deps.current(); if (cur) context.alerts.openEditor(cur, alertId); });
      layer.append(tag);
      const x: { line: IPriceLine | undefined; tag: HTMLButtonElement; level: number; decimals: number; bell?: HTMLButtonElement } = { line, tag, level, decimals: d };
      {
        tag.hidden = !on;
        const bell = document.createElement('button');
        bell.type = 'button';
        bell.className = 'kl-alert-bell';
        bell.append(bellSvg());
        bell.setAttribute('aria-pressed', String(on));
        bell.setAttribute('aria-label', `到價提醒 ${tag.textContent}：${on ? '收起橫線' : '畫出橫線'}`);
        bell.addEventListener('click', (e) => {
          e.stopPropagation();
          flipAlert(alertId);
          update();
        });
        layer.append(bell);
        x.bell = bell;
      }
      lines.set(alertId, x);
    }
    const kept = toggle ? shown.alerts : hiddenStore.get();
    if (kept.length && context.alerts.state() === 'ready') {
      // 刪掉的提醒不再記著
      const all = new Set(context.alerts.list().map((a) => a.id));
      const keep = kept.filter((a) => all.has(a));
      if (keep.length !== kept.length) {
        if (toggle) { shown.alerts = keep; saveShown(); } else hiddenStore.set(keep);
      }
    }
    for (const x of lines.values()) {
      if (x.line) place(x.tag, x.level);
      if (x.bell) placeBell(x.bell, x.level);
    }
    // 現價
    const last = q?.last;
    lastTag.hidden = last === undefined;
    if (last !== undefined) {
      lastTag.textContent = formatPrice(last, d);
      lastTag.setAttribute('aria-label', toggle ? `現價 ${lastTag.textContent}：${shown.last ? '收起橫線' : '畫出橫線'}` : `現價 ${lastTag.textContent}，點了用這個價位設提醒`);
      const ref = changeBase(q);
      lastTag.dataset.dir = ref === undefined || last === ref ? 'flat' : last > ref ? 'up' : 'down';
      place(lastTag, last);
      // 提醒的價位框和現價框疊在一起時，提醒那個往外讓開（兩個數字都看得到；線的位置不變）
      if (!lastTag.hidden) {
        const lastTop = parseFloat(lastTag.style.top);
        for (const x of lines.values()) {
          if (x.tag.hidden || !x.tag.isConnected) continue;
          const top = parseFloat(x.tag.style.top);
          if (Math.abs(top - lastTop) < 19) x.tag.style.top = `${x.level > last ? lastTop - 19 : lastTop + 19}px`;
        }
      }
      const line = { price: last / scale(), color: getComputedStyle(lastTag).color };
      // 價格與顏色沒變就不交給圖表（每次交都會讓圖表整個重畫；盤中每筆成交都會叫到這裡）
      if (!shown.last) {
        if (lastLine) { candles.removePriceLine(lastLine); lastLine = undefined; lastLineSet = { price: Number.NaN, color: '' }; }
      } else {
        if (lastLine && (lastLineSet.price !== line.price || lastLineSet.color !== line.color)) lastLine.applyOptions(line);
        else if (!lastLine) lastLine = candles.createPriceLine({ ...line, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, lineVisible: true });
        lastLineSet = line;
      }
    } else if (lastLine) {
      candles.removePriceLine(lastLine);
      lastLine = undefined;
      lastLineSet = { price: Number.NaN, color: '' };
    }
    deps.extend?.([
      ...[...lines.values()].filter((x) => x.line).map((x): DockLine => ({ price: x.level / scale(), color: deps.accent(), dash: 'dashed' })),
      ...(lastLine ? [{ price: lastLineSet.price, color: lastLineSet.color, dash: 'dotted' } as const] : []),
    ]);
    drawBells(id);
    drawExtremes();
  };
  /** 觸發過的提醒的鈴鐺：一根 K 棒一個，放在最高價上方；捲出圖外的藏起來。 */
  const drawBells = (id: InstrumentId | undefined) => {
    const bars = deps.bars();
    const at = id ? bellBars(context.alerts.events(), id, bars, context.alerts.tradingDay(id)) : [];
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
    if (toggle) {
      shown.last = !shown.last;
      lastTag.setAttribute('aria-pressed', String(shown.last));
      saveShown();
      update();
      return;
    }
    const id = deps.current();
    const last = id ? context.data.quote(id)?.last : undefined;
    if (id) context.alerts.openEditor(id, undefined, last);
  });
  // 點右軸（只有電腦版）：用那個位置的價格設提醒。電腦版可以拖右軸縮放價格，拖完放開也會有 click：按下到放開移動超過 4 px 的不算點。
  // 手機不設（草稿 P10）：右軸上的現價框、提醒價位框各自點，設新的提醒從標題列的鈴鐺；提醒價位框平常藏著，點那個位置不該開一條新的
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
  if (!toggle) holder.addEventListener('click', onAxis);
  const offAlerts = context.alerts.onChange(update);
  const offHidden = toggle ? undefined : hiddenStore.subscribe(() => update());
  const onRange = () => update();
  chart.timeScale().subscribeVisibleLogicalRangeChange(onRange);
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : undefined;
  resize?.observe(holder);
  return {
    update,
    dispose: () => {
      offAlerts();
      offHidden?.();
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
