<!-- 設定頁（docs/tasks/skeleton.md 5c 第 4 點）：推播的開關與「10 秒後送一則測試通知」。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { pushStatus, enablePush, sendTestPush } from '../push.ts';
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
</main>
