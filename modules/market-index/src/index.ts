// 頂端指數（大盤指數第 2 段，D-011、docs/tasks/market-index.md 第 2 節）：外殼的頂端一行留位置（topBar），這個模組放加權。
// - 手機：「加權」、指數、三角形漲跌點數（▲ 紅、▼ 綠，不寫 +／−）、幅度。電腦另加一小段今天的走勢（09:00～13:30 一整天的寬，
//   線跟著時間往右長；參考價一條淡淡的虛線，線在上面是紅、下面是綠）。
// - 點了打開加權的個股頁（外殼給的 open：連動群組 A，手機換到個股頁）。
// - 加權是哪一檔：照 SDK 的 MARKET_INDICES 找商品清單裡有、種類是 index 的（真的行情是 TWSE:IX0001，模擬行情是 SIM:IX0001）；
//   清單裡沒有（還沒拿到、來源沒有指數）時整塊藏著，每秒再找一次，找到就停。
// - 一直收加權的即時成交（外殼給的 keepLive：不跟著自選股與連動群組換）；字每個畫面最多寫一次，走勢最多一秒畫一次。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import { MARKET_INDICES, resolveIndex } from '@istock/sdk';
import type { InstrumentId, Widget, WidgetContext, WidgetFactory } from '@istock/sdk';
import { minuteOf, pointsOf, referenceY, SESSION_MINUTES, sparkPath, topText } from './core.ts';

const NS = 'http://www.w3.org/2000/svg';
/** 電腦版小走勢的大小（像素）。 */
export const SPARK_W = 64;
export const SPARK_H = 18;
/** 💡 走勢最多多久畫一次（毫秒），和自選股的走勢簡圖一樣。 */
const SPARK_INTERVAL_MS = 1000;
/** 💡 商品清單裡還沒有加權時多久再找一次（毫秒）。 */
const RESOLVE_RETRY_MS = 1000;

const TAIEX = MARKET_INDICES[0]!;

const createTopIndex: WidgetFactory<HTMLElement> = (context: WidgetContext<HTMLElement>): Widget => {
  const desktop = context.layout === 'desktop';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = desktop ? 'mi-top mi-top-desk' : 'mi-top';
  button.hidden = true;
  const el = (cls: string) => { const e = document.createElement('span'); e.className = cls; button.append(e); return e; };
  const name = el('mi-name');
  name.textContent = TAIEX.name;
  const last = el('mi-last num');
  const diff = el('mi-diff num');
  const pct = el('mi-pct num');
  let svg: SVGSVGElement | undefined, line: SVGPathElement | undefined, refLine: SVGLineElement | undefined;
  if (desktop) {
    svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'mi-spark');
    svg.setAttribute('viewBox', `0 0 ${SPARK_W} ${SPARK_H}`);
    svg.setAttribute('width', String(SPARK_W));
    svg.setAttribute('height', String(SPARK_H));
    svg.setAttribute('aria-hidden', 'true');
    refLine = document.createElementNS(NS, 'line');
    refLine.setAttribute('class', 'mi-spark-ref');
    refLine.setAttribute('x1', '0');
    refLine.setAttribute('x2', String(SPARK_W));
    line = document.createElementNS(NS, 'path');
    line.setAttribute('class', 'mi-spark-line');
    svg.append(refLine, line);
    button.append(svg);
  }
  context.element.append(button);

  let id: InstrumentId | undefined;
  let disposed = false;
  let frame = 0;
  let sparkTimer: ReturnType<typeof setTimeout> | undefined;
  let sparkAt = 0;
  /** 拿今天的 1 分 K 的那一次（斷線重連、換日後重拿；舊的回來不用）。 */
  let loadGen = 0;
  const points = new Map<number, number>();
  const offs: (() => void)[] = [];

  /** 字一樣就不寫（每筆成交都會叫，寫了就要重排版面）。 */
  const put = (e: HTMLElement, text: string) => { if (e.textContent !== text) e.textContent = text; };
  const drawSpark = () => {
    sparkTimer = undefined;
    sparkAt = performance.now();
    if (!id || !line || !refLine) return;
    const q = context.data.quote(id);
    line.setAttribute('d', sparkPath(points, q?.referencePrice, SPARK_W, SPARK_H));
    const y = referenceY(points, q?.referencePrice, SPARK_H);
    refLine.style.display = y === undefined ? 'none' : '';
    if (y !== undefined) { refLine.setAttribute('y1', String(y)); refLine.setAttribute('y2', String(y)); }
    const lastPoint = [...points.keys()].sort((a, b) => a - b).at(-1);
    const end = lastPoint === undefined ? undefined : points.get(lastPoint);
    line.dataset.dir = end === undefined || q?.referencePrice === undefined ? '' : end > q.referencePrice ? 'up' : end < q.referencePrice ? 'down' : 'flat';
  };
  const scheduleSpark = () => {
    if (!svg || sparkTimer !== undefined) return;
    sparkTimer = setTimeout(drawSpark, Math.max(0, SPARK_INTERVAL_MS - (performance.now() - sparkAt)));
  };
  const render = () => {
    frame = 0;
    if (!id) return;
    const q = context.data.quote(id);
    const t = topText(TAIEX.name, q);
    put(last, t.last);
    put(diff, t.diff);
    put(pct, t.pct);
    diff.dataset.dir = t.dir;
    for (const e of [last, diff, pct]) { e.classList.toggle('up', t.dir === 'up'); e.classList.toggle('down', t.dir === 'down'); }
    button.classList.toggle('stale', q !== undefined && !q.live);
    button.setAttribute('aria-label', `${t.label}。打開${TAIEX.name}的個股頁`);
    if (svg && q?.last !== undefined && q.ts !== undefined) {
      const m = minuteOf(q.ts, id);
      if (m >= 0 && m < SESSION_MINUTES && points.get(m) !== q.last) { points.set(m, q.last); scheduleSpark(); }
    }
  };
  const schedule = () => { if (!frame && !disposed) frame = requestAnimationFrame(render); };
  const loadIntraday = () => {
    if (!svg || !id) return;
    const gen = ++loadGen;
    const target = id;
    context.data.intraday(target).then((bars) => {
      if (disposed || gen !== loadGen) return;
      // 開 App 之前的從 1 分 K 來，之後的已經從報價接上：1 分 K 的收盤價蓋過去（報價接上的是那一分鐘到目前的最後一筆，一樣）
      for (const [m, v] of pointsOf(bars, target)) points.set(m, v);
      scheduleSpark();
    }, () => { /* 拿不到就只畫報價接上的 */ });
  };

  const start = (found: InstrumentId) => {
    id = found;
    button.hidden = false;
    if (context.keepLive) offs.push(context.keepLive(found));
    offs.push(context.data.watch([found], schedule));
    if (svg) {
      offs.push(context.data.onStale(() => { points.clear(); loadIntraday(); }));
      loadIntraday();
    }
    render();
  };
  let retry: ReturnType<typeof setInterval> | undefined;
  const find = () => {
    const found = resolveIndex(TAIEX, (x) => context.data.info(x));
    if (!found) return false;
    if (retry !== undefined) clearInterval(retry);
    retry = undefined;
    start(found);
    return true;
  };
  if (!find()) retry = setInterval(find, RESOLVE_RETRY_MS);

  const onClick = (e: MouseEvent) => {
    if (id) context.open?.(id, { timeStamp: e.timeStamp, kind: 'pointer', repeat: false });
  };
  button.addEventListener('click', onClick);

  return {
    // 頂端一行不跟著哪一檔換：外殼不叫這個
    setInstrument() {},
    dispose() {
      if (disposed) return;
      disposed = true;
      if (retry !== undefined) clearInterval(retry);
      if (sparkTimer !== undefined) clearTimeout(sparkTimer);
      cancelAnimationFrame(frame);
      for (const off of offs.splice(0)) off();
      button.removeEventListener('click', onClick);
      button.remove();
    },
  };
};

export const widgets = { 'top-index': createTopIndex };
