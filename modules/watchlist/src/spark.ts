// 量測用原型（不合併進 main）：自選股每列的走勢簡圖，共用 09:00–13:30 時間軸，參考價以上紅、以下綠，現在的位置有一條直線。
// 用 localStorage 的 istock.sparkProto 切換畫法，量「有／沒有走勢簡圖」與不同畫法的掉格：
// - off：不畫（和現在一樣）
// - svg-full：每次成交把整條線的點重寫一次（最直覺的寫法）
// - svg-tail：已經過去的分鐘一條線（換分鐘或高低範圍變了才重寫），這一分鐘另外一小段（像素位置變了才改）
// - svg-lite：和 svg-tail 一樣，但每列最多一秒畫一次（數字照樣每筆都更新，只有簡圖慢一點跟上）
// - canvas：每次成交把整條線在 canvas 上重畫
// 開 App 前的分時價格（真的要從 1 分 K 拿）這裡用假的隨機走勢補滿，只為了讓線的長度和盤中一樣。
import type { Quote } from '@istock/sdk';

export type SparkMode = 'off' | 'svg-full' | 'svg-tail' | 'svg-lite' | 'canvas';
export const sparkMode = (): SparkMode => {
  const v = typeof localStorage === 'undefined' ? null : localStorage.getItem('istock.sparkProto');
  return v === 'svg-full' || v === 'svg-tail' || v === 'svg-lite' || v === 'canvas' ? v : 'off';
};

const OPEN = 9 * 60;
const SPAN = 270; // 09:00–13:30
const W = 72;
const H = 22;
const NS = 'http://www.w3.org/2000/svg';
let uid = 0;

const minuteOf = (ts: number) => Math.max(0, Math.min(SPAN, Math.floor(((ts / 1e6 + 8 * 3600) % 86400) / 60) - OPEN));

export interface Spark {
  el: Element;
  update(q: Quote | undefined): void;
}

export function createSpark(mode: Exclude<SparkMode, 'off'>): Spark {
  const pts: number[] = [];
  let ref = 0;
  let lo = Infinity;
  let hi = -Infinity;
  let minute = -1;
  let seeded = false;
  const x = (i: number) => Math.round((i / SPAN) * W * 2) / 2;
  const y = (p: number) => (hi === lo ? H / 2 : Math.round((1 - (p - lo) / (hi - lo)) * (H - 2) * 2) / 2 + 1);
  const refY = () => y(ref);

  const seed = (q: Quote, now: number) => {
    // 假的開盤到現在：從參考價隨機走到現價（固定種子，每次一樣）
    let s = q.instrument.length * 7919 + (q.instrument.charCodeAt(q.instrument.length - 1) || 1);
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
    let p = ref;
    for (let i = 0; i < now; i++) {
      p += rnd() * ref * 0.004 + ((q.last! - p) / Math.max(1, now - i)) * 0.6;
      pts[i] = p;
    }
    seeded = true;
  };
  const range = () => {
    let l = Math.min(ref, ...pts.filter((v) => v !== undefined));
    let h = Math.max(ref, ...pts.filter((v) => v !== undefined));
    if (h - l < ref * 0.002) { h += ref * 0.001; l -= ref * 0.001; }
    lo = l; hi = h;
  };
  const pointsOf = (from: number, to: number) => {
    let s = '';
    for (let i = from; i <= to; i++) if (pts[i] !== undefined) s += `${x(i)},${y(pts[i]!)} `;
    return s;
  };

  if (mode === 'canvas') {
    const c = document.createElement('canvas');
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    c.width = W * dpr; c.height = H * dpr;
    c.style.width = `${W}px`; c.style.height = `${H}px`;
    c.className = 'wl-spark-c';
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    const css = getComputedStyle(document.documentElement);
    const up = css.getPropertyValue('--up').trim() || 'red';
    const down = css.getPropertyValue('--down').trim() || 'green';
    const now = css.getPropertyValue('--accent').trim() || 'blue';
    const draw = () => {
      g.clearRect(0, 0, W, H);
      const r = refY();
      const path = new Path2D();
      let first = true;
      for (let i = 0; i <= minute; i++) { const v = pts[i]; if (v === undefined) continue; if (first) { path.moveTo(x(i), y(v)); first = false; } else path.lineTo(x(i), y(v)); }
      g.lineWidth = 1;
      g.save(); g.beginPath(); g.rect(0, 0, W, r); g.clip(); g.strokeStyle = up; g.stroke(path); g.restore();
      g.save(); g.beginPath(); g.rect(0, r, W, H - r); g.clip(); g.strokeStyle = down; g.stroke(path); g.restore();
      g.fillStyle = now; g.fillRect(x(minute), 0, 1, H);
    };
    return {
      el: c,
      update(q) {
        if (!q || q.last === undefined || q.ts === undefined || q.referencePrice === undefined) return;
        ref = q.referencePrice;
        const m = minuteOf(Number(q.ts));
        if (!seeded) seed(q, m);
        minute = m;
        pts[m] = q.last;
        if (q.last < lo || q.last > hi || lo === Infinity) range();
        draw();
      },
    };
  }

  if (mode === 'svg-lite') {
    const inner = createSpark('svg-tail');
    let pending: Quote | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastAt = -Infinity;
    const flush = () => { timer = undefined; lastAt = performance.now(); const q = pending; pending = undefined; inner.update(q); };
    return {
      el: inner.el,
      update(q) {
        pending = q;
        if (timer !== undefined) return;
        const wait = lastAt + 1000 - performance.now();
        if (wait <= 0) flush(); else timer = setTimeout(flush, wait);
      },
    };
  }

  // SVG：一條漸層（參考價那裡一刀切成紅／綠），線、現在線
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', String(W)); svg.setAttribute('height', String(H));
  svg.setAttribute('class', 'wl-spark');
  const id = `wsg${++uid}`;
  const grad = document.createElementNS(NS, 'linearGradient');
  grad.id = id;
  grad.setAttribute('gradientUnits', 'userSpaceOnUse');
  grad.setAttribute('x1', '0'); grad.setAttribute('x2', '0'); grad.setAttribute('y1', '0'); grad.setAttribute('y2', String(H));
  const stops = [0, 1, 2, 3].map((i) => { const s = document.createElementNS(NS, 'stop'); s.setAttribute('class', i < 2 ? 'up' : 'down'); grad.append(s); return s; });
  const defs = document.createElementNS(NS, 'defs');
  defs.append(grad);
  const done = document.createElementNS(NS, 'polyline');
  const live = document.createElementNS(NS, 'polyline');
  for (const l of [done, live]) { l.setAttribute('stroke', `url(#${id})`); l.setAttribute('fill', 'none'); }
  const nowLine = document.createElementNS(NS, 'line');
  nowLine.setAttribute('class', 'now'); nowLine.setAttribute('y1', '0'); nowLine.setAttribute('y2', String(H));
  svg.append(defs, done, live, nowLine);
  let lastRef = NaN;
  let lastLive = '';
  const setStops = () => {
    const off = String(Math.max(0, Math.min(1, refY() / H)));
    if (off === String(lastRef)) return;
    lastRef = Number(off);
    stops[0]!.setAttribute('offset', '0'); stops[1]!.setAttribute('offset', off); stops[2]!.setAttribute('offset', off); stops[3]!.setAttribute('offset', '1');
  };
  const setNow = () => { const v = String(x(minute) + 0.5); nowLine.setAttribute('x1', v); nowLine.setAttribute('x2', v); };
  return {
    el: svg,
    update(q) {
      if (!q || q.last === undefined || q.ts === undefined || q.referencePrice === undefined) return;
      ref = q.referencePrice;
      const m = minuteOf(Number(q.ts));
      if (!seeded) seed(q, m);
      const newMinute = m !== minute;
      minute = m;
      pts[m] = q.last;
      let rescaled = false;
      if (q.last < lo || q.last > hi || lo === Infinity) { range(); rescaled = true; }
      if (mode === 'svg-full') {
        done.setAttribute('points', pointsOf(0, m));
        setStops();
        setNow();
        return;
      }
      // svg-tail：只補最後一點
      if (newMinute || rescaled) {
        done.setAttribute('points', pointsOf(0, Math.max(0, m - 1)));
        setStops();
        setNow();
      }
      const prev = pts[m - 1];
      const s = `${prev === undefined ? '' : `${x(m - 1)},${y(prev)} `}${x(m)},${y(q.last)}`;
      if (s !== lastLive) { lastLive = s; live.setAttribute('points', s); }
    },
  };
}
