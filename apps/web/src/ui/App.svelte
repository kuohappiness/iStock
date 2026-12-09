<!-- 外框：上方的狀態列（連線、來源、市場的狀態一直顯示，5a 第 2 點）、看盤的版面與其他頁面（用網址的 # 切換）。
     到價提醒（第一批 4d）：設提醒的視窗由這裡建、交給面板共用；有還沒看過的觸發時，上方出現「提醒 N」，點了打開提醒面板。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import type { ConnectionState } from '@istock/sdk';
  import type { DataCenter } from '../data/center.ts';
  import type { Links } from '../links.ts';
  import type { PerfRecorder } from '../perf/recorder.ts';
  import type { BoardNav } from '../layout/nav.ts';
  import { connectionText } from '../status.ts';
  import { panelTypes } from '../modules.ts';
  import { LINK_GROUPS } from '../links.ts';
  import { showLoadError } from '../load-error.ts';
  import { createPalette, shortcutLabel, trackActiveLink } from '../palette.ts';
  import { createAlertEditor } from '../alert-editor.ts';
  import { pushEnabled } from '../push.ts';
  import type { Palette } from '../palette.ts';
  import type { LoadFailure } from '../load-error.ts';
  import PerfPage from './PerfPage.svelte';
  import Settings from './Settings.svelte';
  import About from './About.svelte';

  let { center, recorder, links, phone, nav }: { center: DataCenter; recorder: PerfRecorder; links: Links; phone: boolean; nav: BoardNav } = $props();
  let state: ConnectionState = $state({ device: 'connecting', source: null, market: null });
  let route = $state(location.hash || '#/');
  let board: HTMLDivElement;
  let addPanel: ((type: string, link: string | null) => void) | undefined = $state();
  let resetLayout: (() => void) | undefined = $state();
  let unseen = $state(0);
  let newType = $state('');
  let newLink = $state('A');
  let palette: Palette | undefined;
  const status = $derived(connectionText(state));

  onMount(() => {
    state = center.connection();
    const off = center.onConnection((s) => { state = s; });
    // 離開看盤的頁面：等著刪除的群組現在送（第一批 3b）
    const onHash = () => { route = location.hash || '#/'; if (route !== '#/') center.flushGroupDeletes(); };
    window.addEventListener('hashchange', onHash);
    const deps = { center, links, recorder };
    // 代號搜尋（第一批 3a）：選了就切那個連動群組（手機只有 A）；在別的頁面選的，先回看盤。
    const active = trackActiveLink(board);
    const linkNow = () => (phone ? 'A' : active.get());
    palette = createPalette({
      instruments: () => center.instruments(),
      info: (id) => center.info(id),
      watchlist: center.watchlist,
      activeLink: linkNow,
      select: (id, input) => {
        if ((location.hash || '#/') !== '#/') location.hash = '#/';
        links.select(linkNow(), id, input);
      },
    });
    // 設提醒的視窗：報價、自選股、提醒面板都用這一個。
    const editor = createAlertEditor({ info: (id) => center.info(id), quote: (id) => center.quote(id), alerts: center.alerts });
    center.alerts.hooks = { openEditor: (id, alertId) => editor.open(id, alertId), pushEnabled };
    const countUnseen = () => { unseen = center.alerts.unseen().length; };
    const offAlerts = center.alerts.onChange(countUnseen);
    countUnseen();
    let dispose = () => {};
    // 版面的程式第一次用到才下載：下載失敗、建立時出錯，都在看盤區寫出來，不留一片空白（白畫面保護，第一批第 2 段）。
    let closed = false;
    const failed = (kind: LoadFailure) => (error: unknown) => {
      console.error('版面載入失敗', error);
      if (!closed) showLoadError(board, kind, '看盤的版面');
    };
    const start = <T,>(load: Promise<T>, build: (m: T) => void) => {
      load.then((m) => { if (closed) return; try { build(m); } catch (error) { failed('start')(error); } }, failed('load'));
    };
    if (phone) {
      start(import('../layout/phone.ts'), (m) => { const layout = m.createPhone(board, deps, nav); nav.attach(layout); dispose = layout.dispose; });
    } else {
      start(import('../layout/desktop.ts'), (m) => {
        const layout = m.createDesktop(board, deps);
        addPanel = layout.addPanel;
        resetLayout = layout.reset;
        // 桌面的個股就在群組 A 的面板上：不用換頁
        nav.attach({ showStock: () => {}, showAlerts: layout.showAlerts });
        dispose = layout.dispose;
      });
    }
    return () => { closed = true; nav.attach(null); off(); offAlerts(); editor.dispose(); window.removeEventListener('hashchange', onHash); active.dispose(); palette?.dispose(); dispose(); };
  });

  /** 點了提醒的標記：回看盤、打開提醒面板（列出最近 7 天的全部紀錄），這些算看過了。 */
  function openAlerts() {
    nav.request('alerts');
    center.alerts.markSeen();
  }

  function add() {
    if (!newType || !addPanel) return;
    const type = panelTypes.find((p) => p.id === newType);
    addPanel(newType, type?.linkable ? newLink : null);
    newType = '';
  }
</script>

<div class="app" data-route={route}>
  <div class="top-edge" aria-hidden="true"></div>
  <header class="topbar">
    <a class="brand" href="#/">iStock</a>
    <span class="status" role="status" aria-label="連線狀態" data-device={state.device} data-source={state.source ?? 'unknown'}>
      {#each status as item}
        <span class={`pill ${item.tone}`} data-kind={item.kind}><span class="pill-text">{item.text}</span></span>
      {/each}
    </span>
    {#if unseen > 0}
      <button type="button" class="alert-badge" onclick={openAlerts} aria-label={`${unseen} 則還沒看過的提醒，打開提醒面板`}>提醒 {unseen}</button>
    {/if}
    <span class="sr-only" role="status">{unseen > 0 ? `有 ${unseen} 則還沒看過的提醒` : ''}</span>
    <nav class="nav">
      <button type="button" class="search-open" onclick={() => palette?.open()} aria-label="搜尋代號" aria-keyshortcuts="Control+K Meta+K">搜尋<kbd class="search-key">{shortcutLabel()}</kbd></button>
      <a href="#/" aria-current={route === '#/' ? 'page' : undefined}>看盤</a>
      <a href="#/perf" aria-current={route === '#/perf' ? 'page' : undefined}>效能紀錄</a>
      <a href="#/settings" aria-current={route === '#/settings' ? 'page' : undefined}>設定</a>
      <a href="#/about" aria-current={route === '#/about' ? 'page' : undefined}>關於</a>
    </nav>
    {#if addPanel && route === '#/'}
      <span class="add-panel">
        <select bind:value={newType} aria-label="新增面板">
          <option value="">＋ 面板</option>
          {#each panelTypes.filter((p) => p.devices.includes('desktop')) as p}
            <option value={p.id}>{p.title}</option>
          {/each}
        </select>
        <select bind:value={newLink} aria-label="連動群組">
          {#each LINK_GROUPS as g}<option value={g}>群組 {g}</option>{/each}
        </select>
        <button type="button" onclick={add} disabled={!newType}>加入</button>
        <button type="button" onclick={() => resetLayout?.()}>預設版面</button>
      </span>
    {/if}
  </header>
  <main class="board" bind:this={board} hidden={route !== '#/'}></main>
  {#if route === '#/perf'}
    <PerfPage {center} {recorder} />
  {:else if route === '#/settings'}
    <Settings />
  {:else if route === '#/about'}
    <About />
  {/if}
</div>
