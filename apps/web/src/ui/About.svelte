<!-- 關於頁（docs/tasks/skeleton.md 5c 第 3 點、D-004 第 4 點）：照 Lightweight Charts 的 NOTICE 標示作者、放一個固定連結。
     連結帶 rel="noreferrer"：點了不會把這個網站的網址送出去（圖上內建的標誌連結關掉了）。 -->
<script lang="ts">
  // 打包時填進來（vite.config.ts 的 buildId）
  const build: string = __ISTOCK_BUILD__;
</script>

<main class="page about">
  <h1>關於</h1>
  <p>iStock：盤中即時看盤。</p>
  <p class="hint">這一版：<span data-testid="build-id">{build}</span></p>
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
