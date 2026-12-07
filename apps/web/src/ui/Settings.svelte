<!-- 設定頁（docs/tasks/skeleton.md 5c 第 4 點）：推播的開關與「10 秒後送一則測試通知」；外觀（第一批第 2 段的設計提案試看）。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { pushStatus, enablePush, sendTestPush } from '../push.ts';
  import { THEMES, currentTheme, setTheme } from '../theme.ts';
  let theme = $state(currentTheme());
  let status = $state('檢查中…');
  let message = $state('');
  let busy = $state(false);

  onMount(() => { void refresh(); });

  async function refresh() { status = await pushStatus(); }
  async function enable() {
    busy = true;
    message = await enablePush();
    busy = false;
    await refresh();
  }
  async function test() {
    busy = true;
    message = await sendTestPush();
    busy = false;
  }
</script>

<main class="page settings">
  <h1>設定</h1>
  <section>
    <h2>通知</h2>
    <p>狀態：<span data-testid="push-status">{status}</span></p>
    <button type="button" onclick={enable} disabled={busy}>開啟通知</button>
    <button type="button" onclick={test} disabled={busy}>10 秒後送一則測試通知</button>
    {#if message}<p role="status">{message}</p>{/if}
    <p class="hint">iPhone、iPad 要先把 iStock 加到主畫面、從主畫面打開，才收得到通知。</p>
  </section>
  <section>
    <h2>外觀</h2>
    <label>設計：
      <select data-testid="theme" bind:value={theme} onchange={() => setTheme(theme)}>
        {#each THEMES as t (t.id)}<option value={t.id}>{t.label}</option>{/each}
      </select>
    </label>
    <p class="hint">三套設計提案（深色、淺色各一）先在這裡試看；挑好一套之後，那套會變成預設，其他的拿掉。只存在這台裝置上。</p>
  </section>
</main>
