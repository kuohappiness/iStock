<!-- 設定頁〈外觀〉的即時預覽（第一批第 5 段之後，使用者 2026-12-09 要的）：改設定時不用切回看盤就看得到變化。
     自選股、報價、五檔、K 線各一小塊，全部用樣式變數畫，所以和改到 <html> 上的值同一刻變；資料是寫死的範例，不是行情。
     表格與報價借用面板模組自己的樣式（loadStyles 只載樣式、不跑模組程式），模組改樣式時預覽跟著變；K 線是 canvas 畫的，這裡用 SVG 照它的顏色變數另畫。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { loadStyles } from '../modules.ts';

  let { flashMs = 400 }: { flashMs?: number } = $props();

  const rows = [
    { name: '範例一', last: '612.00', diff: '+8.00', pct: '+1.32%', cls: 'up' },
    { name: '範例二', last: '48.35', diff: '-0.65', pct: '-1.33%', cls: 'down' },
    { name: '範例三', last: '102.50', diff: '0.00', pct: '0.00%', cls: 'flat' },
    { name: '範例四', last: '25.10', diff: '+0.10', pct: '+0.40%', cls: 'up', stale: true },
    { name: '範例五', last: '27.50', diff: '+2.50', pct: '+10.00%', cls: 'up', limit: 'up' },
  ];
  const book = [
    { bidSize: 152, bid: '611.00', ask: '612.00', askSize: 88 },
    { bidSize: 310, bid: '610.00', ask: '613.00', askSize: 205 },
    { bidSize: 97, bid: '609.00', ask: '614.00', askSize: 140 },
  ];
  // K 線：14 根，開高低收（範例的數字）；成交量另一列
  const bars: [number, number, number, number, number][] = [
    [598, 603, 596, 601, 40], [601, 604, 597, 598, 35], [598, 600, 593, 595, 52], [595, 602, 594, 600, 48],
    [600, 607, 599, 605, 61], [605, 606, 600, 602, 30], [602, 609, 601, 608, 57], [608, 611, 603, 604, 44],
    [604, 606, 598, 600, 50], [600, 605, 599, 604, 38], [604, 612, 603, 610, 72], [610, 613, 606, 607, 41],
    [607, 610, 602, 604, 36], [604, 614, 603, 612, 66],
  ];
  const W = 280, H = 120, VOL = 28;
  const hi = Math.max(...bars.map((b) => b[1])) + 2, lo = Math.min(...bars.map((b) => b[2])) - 2;
  const y = (p: number) => ((hi - p) / (hi - lo)) * (H - VOL - 8) + 4;
  const maxVol = Math.max(...bars.map((b) => b[4]));
  const ma = bars.map((_, i) => { const s = bars.slice(Math.max(0, i - 4), i + 1); return s.reduce((n, b) => n + b[3], 0) / s.length; });
  const ticks = [lo + 3, (hi + lo) / 2, hi - 3].map((p) => Math.round(p));

  // 閃色：每 2 秒讓範例一的成交價閃一次（漲、跌輪流），長短照設定
  let flash = $state('');
  let up = true;
  // 座標軸：SVG 會跟著寬度縮放，字級用 --pv-k 抵掉（和真的 K 線一樣大），軸的寬度也照實際的 44 像素算（最多佔四成），窄的時候字才不被切掉
  let chartWidth = $state(W);
  const k = $derived(chartWidth > 0 ? W / chartWidth : 1);
  const AXIS = $derived(Math.min(W * 0.4, 44 * k));
  const STEP = $derived((W - AXIS) / bars.length);
  const maPath = $derived(ma.map((v, i) => `${i ? 'L' : 'M'}${(i + 0.5) * STEP} ${y(v)}`).join(' '));
  onMount(() => {
    void loadStyles(['istock.watchlist', 'istock.quote', 'istock.book']);
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    let off: ReturnType<typeof setTimeout> | undefined;
    const tick = setInterval(() => {
      if (flashMs <= 0 || motion.matches || document.hidden) return;
      flash = up ? 'flash-up' : 'flash-down';
      up = !up;
      clearTimeout(off);
      off = setTimeout(() => { flash = ''; }, flashMs);
    }, 2000);
    return () => { clearInterval(tick); clearTimeout(off); };
  });
</script>

<div class="pv" role="group" data-testid="appearance-preview" aria-label="外觀預覽">
  <table class="wl-table pv-watchlist">
    <thead><tr><th>名稱</th><th class="num">成交</th><th class="num">漲跌</th><th class="num">幅度</th></tr></thead>
    <tbody>
      {#each rows as r, i (r.name)}
        <tr class={[i === 0 && 'selected', r.stale && 'stale']} data-limit={r.limit}>
          <td class="wl-name">{r.name}</td>
          <td class={['num', 'wl-c-last', r.cls, i === 0 && flash]} data-testid={i === 0 ? 'preview-last' : undefined}>{r.last}</td>
          <td class={['num', r.cls]}>{r.diff}</td>
          <td class={['num', r.cls]}>{r.pct}</td>
        </tr>
      {/each}
    </tbody>
  </table>
  <div class="pv-side">
    <div class="qt-price-row pv-quote">
      <span class="qt-last num up" data-testid="preview-price">612.00</span>
      <span class="num up">+8.00</span><span class="num up">+1.32%</span>
    </div>
    <table class="bk-table pv-book">
      <thead><tr><th class="num pv-size">買量</th><th class="num">買價</th><th class="num">賣價</th><th class="num pv-size">賣量</th></tr></thead>
      <tbody>
        {#each book as b (b.bid)}
          <tr><td class="num bid pv-size">{b.bidSize}</td><td class="num bid">{b.bid}</td><td class="num ask">{b.ask}</td><td class="num ask pv-size">{b.askSize}</td></tr>
        {/each}
      </tbody>
    </table>
  </div>
  <svg class="pv-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="K 線預覽" data-testid="preview-chart" bind:clientWidth={chartWidth} style:--pv-k={k}>
    <rect class="pv-chart-bg" x="0" y="0" width={W} height={H} />
    {#each ticks as t (t)}
      <line class="pv-grid" x1="0" x2={W - AXIS} y1={y(t)} y2={y(t)} />
      <text class="pv-axis" x={W - 2 * k} y={y(t) + 4 * k}>{t}</text>
    {/each}
    <line class="pv-border" x1={W - AXIS} x2={W - AXIS} y1="0" y2={H} />
    {#each bars as [o, h, l, c, v], i (i)}
      {@const rising = c >= o}
      {@const x = (i + 0.5) * STEP}
      <rect class={rising ? 'pv-vol-up' : 'pv-vol-down'} x={x - STEP * 0.35} y={H - (v / maxVol) * VOL} width={STEP * 0.7} height={(v / maxVol) * VOL} />
      <line class={rising ? 'pv-candle-up' : 'pv-candle-down'} x1={x} x2={x} y1={y(h)} y2={y(l)} />
      <rect class={rising ? 'pv-candle-up' : 'pv-candle-down'} x={x - STEP * 0.3} y={y(Math.max(o, c))} width={STEP * 0.6} height={Math.max(1, Math.abs(y(o) - y(c)))} />
    {/each}
    <path class="pv-ma" d={maPath} />
  </svg>
</div>
