<!-- 配對頁（docs/tasks/skeleton.md 5a 第 4 點）：輸入伺服器的管理指令（istock-admin pair）給的 8 碼配對碼。
     配對成功後伺服器在 cookie 裡放這台裝置的鑰匙（程式碰不到），頁面重新載入，出現預設的版面。 -->
<script lang="ts">
  import * as api from '../data/api.ts';
  let { onPaired }: { onPaired: (deviceId: string) => void } = $props();
  let code = $state('');
  let message = $state('');
  let busy = $state(false);

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const text = code.trim().toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(text)) { message = '配對碼是 8 個英文字母或數字。'; return; }
    busy = true;
    message = '';
    try {
      const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
      const result = await api.pair(text, standalone);
      if (result.ok && result.deviceId) onPaired(result.deviceId);
      else message = '配對碼不對或已經過期，請在伺服器上重新產生一組。';
    } catch {
      message = '連不上伺服器。確認伺服器開著、這台裝置連得到它。';
    } finally {
      busy = false;
    }
  }
</script>

<main class="pair">
  <h1>iStock</h1>
  <p>這台裝置還沒配對。在伺服器的電腦上執行 <code>pnpm istock-admin pair</code>，把顯示的配對碼輸入這裡。</p>
  <form onsubmit={submit}>
    <label for="pair-code">配對碼</label>
    <input id="pair-code" name="code" bind:value={code} autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="8" inputmode="text" required />
    <button type="submit" disabled={busy}>配對</button>
  </form>
  {#if message}<p class="error" role="alert">{message}</p>{/if}
</main>
