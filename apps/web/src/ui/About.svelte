<!-- 關於頁（docs/tasks/skeleton.md 5c 第 3 點、D-004 第 4 點）：照 Lightweight Charts 的 NOTICE 標示作者、放一個固定連結。
     連結帶 rel="noreferrer"：點了不會把這個網站的網址送出去（圖上內建的標誌連結關掉了）。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { topVerdict, type TopFacts } from '../top-check.ts';
  import { readTopFacts } from '../top-facts.ts';

  // 打包時填進來（vite.config.ts 的 buildId）
  const build: string = __ISTOCK_BUILD__;

  // 頂端檢查（top-check.ts）：畫完之後量一次
  let probe: HTMLElement | undefined = $state();
  let facts: TopFacts | null = $state(null);
  onMount(() => {
    const measure = () => { if (probe) facts = readTopFacts(probe); };
    measure();
    // 轉向之後重量（橫放、直放的狀態列不一樣）
    addEventListener('resize', measure);
    return () => removeEventListener('resize', measure);
  });
  const verdict = $derived(facts ? topVerdict(facts) : null);
</script>

<main class="page about">
  <h1>關於</h1>
  <p>iStock：盤中即時看盤。</p>
  <p class="hint">這一版：<span data-testid="build-id">{build}</span></p>
  <div class="sa-probe" bind:this={probe}></div>
  {#if facts && verdict}
    <p class="hint" data-testid="top-check" data-kind={verdict.kind}>
      頂端檢查：{facts.standalone ? '主畫面 App' : '瀏覽器'}｜狀態列設定 {facts.statusBarStyle ?? '沒寫'}｜安全區域 {facts.insetTop}｜高度 {facts.innerHeight}／{facts.screenHeight}｜頂端點到 {facts.hit ? facts.hit.label : '沒有'}<br />
      {verdict.text}
    </p>
  {/if}
  <h2>使用的開源軟體</h2>
  <ul>
    <li>
      K 線圖：TradingView Lightweight Charts™<br />
      Copyright (c) 2025 TradingView, Inc.
      <a href="https://www.tradingview.com/" rel="noreferrer" target="_blank">https://www.tradingview.com/</a>
      （Apache License 2.0）
    </li>
    <li>多面板版面：dockview（MIT License）</li>
    <li>畫面框架：Svelte（MIT License）</li>
  </ul>
</main>
