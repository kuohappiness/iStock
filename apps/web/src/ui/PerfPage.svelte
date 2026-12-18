<!-- 效能紀錄頁（docs/tasks/skeleton.md 5c 第 1、2 點）：每種情況的次數、中位數、p95、最大值；
     和下載的 JSON、istock-admin perf 印的用同一份程式算（summarizePerf，5-13）。不顯示、不記股票代號。
     模組自己記的量測（localStorage 的 istock.perf.module.* ，例如畫線同步的毫秒數，畫線第 7 段）另外列在下面，只有數字。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { summarizePerf } from '@istock/sdk';
  import type { PerfGroup, Stat } from '@istock/sdk';
  import type { DataCenter } from '../data/center.ts';
  import { uploadPerf } from '../data/api.ts';
  import type { PerfRecorder } from '../perf/recorder.ts';
  import { autoSwitch } from '../perf/auto.ts';

  let { center, recorder }: { center: DataCenter; recorder: PerfRecorder } = $props();
  let groups: PerfGroup[] = $state([]);
  let frameMs = $state(0);
  let frames: ReturnType<PerfRecorder['report']>['frames'] = $state(null);
  let total = $state(0);
  let times = $state(100);
  let running = $state(false);
  let progress = $state('');
  let noCache = $state(false);
  let skipMemory = $state(false);
  let cellular = $state(false);
  let message = $state('');
  let abort: AbortController | undefined;

  /** 模組自己記的量測：每個鍵一張小表（標題、每列一組毫秒數）。 */
  const MODULE_PREFIX = 'istock.perf.module.';
  type ModulePerf = { key: string; title: string; rows: { label: string; ms: number[] }[] };
  let modules: ModulePerf[] = $state([]);
  const readModules = () => {
    const out: ModulePerf[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(MODULE_PREFIX)) continue;
        const v = JSON.parse(localStorage.getItem(key) ?? 'null') as { title?: unknown; rows?: unknown } | null;
        if (!v || typeof v.title !== 'string' || !Array.isArray(v.rows)) continue;
        const rows = v.rows.flatMap((r: { label?: unknown; ms?: unknown }) => (typeof r?.label === 'string' && Array.isArray(r.ms) ? [{ label: r.label, ms: r.ms.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)) }] : []));
        out.push({ key, title: v.title, rows });
      }
    } catch { /* 讀不到就不列 */ }
    modules = out.sort((a, b) => a.key.localeCompare(b.key));
  };
  const stat = (xs: number[]) => {
    if (!xs.length) return '—';
    const s = [...xs].sort((a, b) => a - b);
    const at = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
    return `${at(0.5)} / ${at(0.95)} / ${s.at(-1)}`;
  };

  const refresh = () => {
    const report = recorder.report();
    groups = summarizePerf(report);
    frameMs = report.frameMs;
    frames = report.frames;
    total = report.switches.length;
  };
  onMount(() => {
    noCache = center.bypassCache;
    skipMemory = center.skipMemory;
    cellular = recorder.cellular;
    refresh();
    readModules();
    // 模組的量測寫在 localStorage，同一頁寫的沒有事件：開著這一頁時每秒重讀
    const timer = setInterval(readModules, 1000);
    const off = recorder.onChange(refresh);
    return () => { clearInterval(timer); off(); };
  });

  const ms = (v: number | undefined) => (v === undefined ? '—' : v.toFixed(1));
  const cell = (s: Stat | null) => (s ? `${ms(s.median)} / ${ms(s.p95)} / ${ms(s.max)}` : '—');
  const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(1)}%`);

  async function calibrate() {
    running = true; progress = '閒著量正常畫面間隔（5 秒，別動）…';
    await recorder.calibrate();
    running = false; progress = '';
  }
  async function auto() {
    running = true;
    abort = new AbortController();
    location.hash = '#/';
    await new Promise((r) => setTimeout(r, 300));
    try {
      await autoSwitch(recorder, times, { signal: abort.signal, onStep: (n) => { progress = `自動切換 ${n} / ${times}`; } });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    running = false; progress = '';
    location.hash = '#/perf';
  }
  async function measureFrames() {
    running = true; progress = '量 60 秒的掉格（回到看盤頁）…';
    location.hash = '#/';
    await recorder.measureFrames(60_000);
    location.hash = '#/perf';
    running = false; progress = '';
  }
  function download() {
    const blob = new Blob([JSON.stringify(recorder.report(), null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'istock-perf.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  async function upload() {
    message = (await uploadPerf(recorder.report()).catch(() => false)) ? '上傳了：在伺服器上用 istock-admin perf 看。' : '上傳失敗。';
  }
  function clear() {
    recorder.clear();
    try { for (const m of modules) localStorage.removeItem(m.key); } catch { /* 清不掉就算了 */ }
    readModules();
    message = '清掉了。';
  }
</script>

<main class="page perf">
  <h1>效能紀錄</h1>
  <p>正常畫面間隔：<span data-testid="frame-ms">{ms(frameMs)}</span> 毫秒。共 <span data-testid="perf-total">{total}</span> 次切換。
    {#if frames}掉格 {frames.dropped} 格、最長一格 {ms(frames.longestMs)} 毫秒、長任務 {frames.longTasks ?? '—'} 次。{/if}</p>
  <div class="controls">
    <label><input type="checkbox" bind:checked={noCache} onchange={() => { center.bypassCache = noCache; }} data-testid="no-cache" /> 這次不用快取</label>
    <label><input type="checkbox" bind:checked={skipMemory} onchange={() => { center.skipMemory = skipMemory; }} data-testid="skip-memory" /> 略過記憶體（量 IndexedDB）</label>
    <label><input type="checkbox" bind:checked={cellular} onchange={() => { recorder.cellular = cellular; }} /> 現在用行動網路</label>
    <button type="button" onclick={calibrate} disabled={running}>量正常畫面間隔</button>
    <label>自動切換 <input type="number" min="1" max="1000" bind:value={times} data-testid="auto-times" /> 次</label>
    <button type="button" onclick={auto} disabled={running} data-testid="auto-run">開始</button>
    {#if running}<button type="button" onclick={() => abort?.abort()}>停</button>{/if}
    <button type="button" onclick={measureFrames} disabled={running}>量 60 秒的掉格</button>
    <button type="button" onclick={download}>下載 JSON</button>
    <button type="button" onclick={upload} data-testid="upload">上傳到伺服器</button>
    <button type="button" onclick={clear}>清除</button>
  </div>
  {#if progress}<p role="status">{progress}</p>{/if}
  {#if message}<p role="status">{message}</p>{/if}
  <table class="perf-table" data-testid="perf-table">
    <thead>
      <tr><th>情況</th><th>次數</th><th>沒畫完</th><th>價格延遲 中位數 / p95 / 最大（毫秒）</th><th>趕上下一個畫面</th><th>K 線完整（第二個回呼）</th><th>K 線完整（第一個回呼）</th></tr>
    </thead>
    <tbody>
      {#each groups as g}
        <tr data-key={g.key}>
          <td>{g.key}</td><td>{g.total}</td><td>{pct(g.interruptedRatio)}</td><td>{cell(g.price)}</td><td>{pct(g.nextFrameRatio)}</td><td>{cell(g.chart)}</td><td>{cell(g.chartFirst)}</td>
        </tr>
      {/each}
    </tbody>
  </table>
  {#each modules as m (m.key)}
    <h2>{m.title}</h2>
    <table class="perf-table" data-testid="perf-module" data-module={m.key}>
      <thead><tr><th>項目</th><th>次數</th><th>中位數 / p95 / 最大</th></tr></thead>
      <tbody>
        {#each m.rows as r}
          <tr><td>{r.label}</td><td>{r.ms.length}</td><td>{stat(r.ms)}</td></tr>
        {/each}
      </tbody>
    </table>
  {/each}
</main>
