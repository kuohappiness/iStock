<!-- 外框：頂端一行（電腦版連線狀態一直顯示，5a 第 2 點；手機只在有狀況時浮出）、看盤的版面與其他頁面（用網址的 # 切換）。
     到價提醒（第一批 4d）：設提醒的視窗由這裡建、交給面板共用；觸發當下浮出提示（手機 alert-toast.ts，電腦、iPad alert-desk.ts）。
     電腦版（docs/tasks/desktop-layout.md 第 2 段）：頂端一行由左到右是 iStock、加權指數（頂端指數模組放進 topBar 的位置）、中間的搜尋框、
     右邊連線狀態與時間、設定齒輪、鎖頭；不放提醒鈴鐺（還沒看過的數字寫在左下「到價提醒」分頁的標籤上，由那個面板自己寫）。
     iPad（第 7 段，layout/form.ts 判斷）：最左邊多一個側欄圖示（橫放收起左欄、直放收起下方那一塊）；直放時搜尋框收成右邊的放大鏡；鎖頭按住看說明。
     效能紀錄與關於從設定頁進去；加面板、預設版面在編輯版面時頂端一行下面多出來的那一條。
     手機（docs/plans/ui-design.md〈手機版（談定的樣子）〉）：上方平常不佔一行、不寫時間；左邊是加權指數（topBar 的位置）；連線有狀況才在右上角浮出小標籤，
     換頁、搜尋、提醒、設定都在底部快捷列；還沒看過的提醒數寫在快捷列「提醒」那一格的右上角。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import type { ConnectionState } from '@istock/sdk';
  import type { AccountHub } from '../data/account.ts';
  import { createEye } from '../privacy-eye.ts';
  import type { Privacy } from '../privacy.ts';
  import type { DataCenter } from '../data/center.ts';
  import type { Links } from '../links.ts';
  import type { PerfRecorder } from '../perf/recorder.ts';
  import type { BoardNav } from '../layout/nav.ts';
  import { topStatus } from '../status.ts';
  import { localParts } from '@istock/sdk';
  import type { PhonePage } from '../layout/phone.ts';
  import { groupTypes, pageTypes, panelTypes, readsAccount } from '../modules.ts';
  import { mountPage } from '../layout/page.ts';
  import { listedPages, pageHash, pageOf, trialPages } from '../layout/pages.ts';
  import type { PageType } from '../modules.ts';
  import { LINK_GROUPS } from '../links.ts';
  import { showLoadError } from '../load-error.ts';
  import { createPalette, shortcutLabel, trackActiveLink } from '../palette.ts';
  import { createAlertEditor } from '../alert-editor.ts';
  import { createAlertToast } from '../alert-toast.ts';
  import { createDeskAlerts } from '../alert-desk.ts';
  import { pushEnabled } from '../push.ts';
  import { watchForm } from '../layout/form-watch.ts';
  import type { SideState } from '../layout/desktop.ts';
  import { pressHint } from './press-hint.ts';
  import { mountWidgets } from '../layout/widgets.ts';
  import { onTopPrefs, topIndex, topSearch } from '../top-prefs.ts';
  import { onTradesPref, showTrades } from '../trades-pref.ts';
  import type { Palette } from '../palette.ts';
  import type { LoadFailure } from '../load-error.ts';
  import PerfPage from './PerfPage.svelte';
  import Settings from './Settings.svelte';
  import About from './About.svelte';

  let { center, account, privacy, recorder, links, phone, nav }: { center: DataCenter; account: AccountHub; privacy: Privacy; recorder: PerfRecorder; links: Links; phone: boolean; nav: BoardNav } = $props();
  let state: ConnectionState = $state({ device: 'connecting', source: null, market: null });
  let route = $state(location.hash || '#/');
  let board: HTMLDivElement;
  /** 電腦版頂端一行留給模組的位置（topBar：頂端的加權，大盤指數第 2 段；手機不放，使用者 2026-12-16）。 */
  let topSlot: HTMLSpanElement | undefined;
  /** 遮住金額的眼睛（帳務第 3 段）：這台伺服器有帳務才出現；手機的在庫存面板右上角（layout/host.ts）。 */
  let hasAccount = $state(false);
  const eye = (slot: HTMLElement) => { const e = createEye(privacy, 'top-icon'); slot.append(e.element); return { destroy: () => e.dispose() }; };
  /** 整頁（交易分析第 4 段，layout/page.ts）：網址是 #/page/<id> 時佔滿頂端一行下面；看盤那一塊只是藏起來。 */
  const page = $derived(pageOf(route, pageTypes));
  const pageForm = $derived(phone ? 'phone' as const : form);
  const pages = $derived(listedPages(pageTypes, { form: pageForm, hasAccount, readsAccount }));
  const trials = $derived(trialPages(pageTypes, { form: pageForm, hasAccount, readsAccount }));
  const fullPage = (element: HTMLElement, type: PageType) => {
    const mounted = mountPage(element, type, {
      data: center, layout: phone ? 'phone' : 'desktop', accountFor: account.accountFor, settingsFor: (module) => center.settingsFor(module),
    });
    return { destroy: () => mounted.dispose() };
  };
  let addPanel: ((type: string, link: string | null) => void) | undefined = $state();
  let resetLayout: (() => void) | undefined = $state();
  /** 電腦版的編輯版面（docs/tasks/desktop-layout.md 第 1 段第 3 點）：打開 App 時鎖定，點上方最右邊的鎖頭切換。 */
  let setEditing: ((on: boolean) => void) | undefined = $state();
  let editing = $state(false);
  /** iPad 的排法（橫放、直放；滑鼠是 desk）與左欄（直放是下方那一塊）收起來沒有。手機不看。 */
  // svelte-ignore state_referenced_locally
  const forms = phone ? undefined : watchForm();
  let form = $state(forms?.current() ?? 'desk');
  let side: SideState = $state({ available: false, folded: false });
  let setFolded: ((on: boolean) => void) | undefined = $state();
  let unseen = $state(0);
  // 頂端的搜尋框：設定裡可以藏起來，預設藏（使用者 2026-12-14）；藏著時 Ctrl+K 照樣打開
  let showSearch = $state(topSearch());
  $effect(() => onTopPrefs(() => { showSearch = topSearch(); }));
  // 「＋ 面板」只在設定開著逐筆時列出逐筆；編輯版面按 × 關掉逐筆（＝設定關掉）時馬上跟著拿掉
  let tradesOn = $state(showTrades());
  $effect(() => onTradesPref(() => { tradesOn = showTrades(); }));
  let newType = $state('');
  let newLink = $state('A');
  let palette: Palette | undefined;
  /** 正在看的那一檔（群組 A）的市場現在是哪一段盤中（夜盤）：台股休市時頂端寫它，不寫「休市」。 */
  let session: string | undefined = $state();
  const syncSession = () => { const id = links.current('A'); session = id === undefined ? undefined : center.openSession(id); };
  const top = $derived(topStatus(state, !phone, session));
  let phonePage: PhonePage = $state('list');
  let clock = $state('');
  /** 頂端一行的日期與時間：行情時鐘（伺服器的時間推算的），台北時間 2026-12-15 13:43:24（不寫星期；草稿 P10）。 */
  const tick = () => {
    syncSession();
    const { day, microsOfDay } = localParts(center.now(), 'TWSE');
    const s = Math.floor(microsOfDay / 1_000_000);
    const pad = (n: number) => String(n).padStart(2, '0');
    clock = `${day} ${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
  };
  /** 底部快捷列哪一格是目前的頁面：效能紀錄、關於、試用中的頁是從設定頁進去的，算在設定。 */
  const tab = $derived(route === '#/' ? (phonePage === 'alerts' ? 'alerts' : 'list') : page && !page.hidden ? `page-${page.id}` : 'settings');
  /** 手機的整頁讀帳務時，遮住金額的眼睛放右上角；那一格的寬度寫在 --page-corner，模組自己讓開（packages/sdk 的 PageContext）。 */
  const pageEye = (slot: HTMLElement) => { const e = createEye(privacy, 'privacy-eye-phone'); slot.append(e.element); return { destroy: () => e.dispose() }; };

  onMount(() => {
    state = center.connection();
    const off = center.onConnection((s) => { state = s; syncSession(); });
    const offSession = links.onSelect(() => queueMicrotask(syncSession));
    syncSession();
    // 離開看盤的頁面：等著刪除的群組現在送（第一批 3b）
    const onHash = () => { route = location.hash || '#/'; if (route !== '#/') center.flushGroupDeletes(); };
    window.addEventListener('hashchange', onHash);
    const { accountFor } = account;
    const deps = { center, accountFor, privacy, links, recorder };
    hasAccount = account.available();
    const offAccount = account.onAvailable(() => { hasAccount = account.available(); });
    // 代號搜尋（第一批 3a）：選了就切那個連動群組（手機只有 A）；在別的頁面選的，先回看盤。
    const active = trackActiveLink(board);
    const linkNow = () => (phone ? 'A' : active.get());
    palette = createPalette({
      instruments: () => center.instruments(),
      info: (id) => center.info(id),
      serverList: center.serverList,
      watchlist: center.watchlist,
      activeLink: linkNow,
      select: (id, input) => {
        if ((location.hash || '#/') !== '#/') location.hash = '#/';
        links.select(linkNow(), id, input);
      },
    });
    // 設提醒的視窗：報價、自選股、提醒面板都用這一個。
    const editor = createAlertEditor({ info: (id) => center.info(id), quote: (id) => center.quote(id), alerts: center.alerts, phone });
    center.alerts.hooks = { openEditor: (id, alertId, price) => editor.open(id, alertId, price), pushEnabled };
    const countUnseen = () => { unseen = center.alerts.unseen().length; };
    const offAlerts = center.alerts.onChange(countUnseen);
    countUnseen();
    let dispose = () => {};
    forms?.onChange((f) => { form = f; });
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
      start(import('../layout/phone.ts'), (m) => {
        const layout = m.createPhone(board, deps, nav, { onPage: (p) => { phonePage = p; }, search: () => palette?.open() });
        nav.attach(layout);
        dispose = layout.dispose;
      });
    } else {
      start(import('../layout/desktop.ts'), (m) => {
        const layout = m.createDesktop(board, deps, forms!, (s) => { side = s; });
        addPanel = layout.addPanel;
        resetLayout = layout.reset;
        setEditing = layout.setEditing;
        setFolded = layout.setFolded;
        // 桌面的個股就在群組 A 的面板上：不用換頁
        // 提醒（提示的「查看」）：切到左下「到價提醒」那一頁；被關掉了就切到全部提醒（版面裡有的話）。
        // 按了「查看」就算看過：那一頁本來就開著時切過去不會有「變成看得到」，數字要在這裡清（第 2 輪 R2-M1）
        nav.attach({ showList: () => {}, showStock: () => {}, showAlerts: () => { if (layout.reveal('stock-alerts') || layout.reveal('alerts')) center.alerts.markSeen(); } });
        dispose = layout.dispose;
      });
    }
    // 電腦版頂端一行的位置（topBar）：頂端指數模組放加權，設定頁打開才放（預設關，使用者 2026-12-16；手機不放：加權加進自選股、
    // 底部的大盤也看得到，不佔最上面一行）。點了打開那一檔的個股頁（連動群組 A；在別的頁面先回看盤）
    let topWidgets: { dispose(): void } | undefined;
    const syncTopWidgets = () => {
      const want = !phone && !!topSlot && topIndex();
      if (want === !!topWidgets) return;
      if (topWidgets) { topWidgets.dispose(); topWidgets = undefined; return; }
      topWidgets = mountWidgets('topBar', topSlot!, {
        data: center, watchlist: center.watchlist, alerts: center.alerts, accountFor, layout: 'desktop',
        open: (id, input) => {
          if ((location.hash || '#/') !== '#/') location.hash = '#/';
          links.select('A', id, input);
        },
        keepLive: (id) => center.keepLive(id),
      });
    };
    syncTopWidgets();
    const offTopPrefs = onTopPrefs(syncTopWidgets);
    // 時間只有電腦版的頂端一行寫（手機不寫：手機本來就看得到時間，使用者 2026-12-14）
    if (!phone) tick();
    const timer = phone ? undefined : setInterval(tick, 1000);
    // 到價的提示：手機從底部快捷列上方浮出（alert-toast.ts）；電腦、iPad 在上方中間、有提示音（alert-desk.ts），「查看」切到那一檔與到價提醒那一頁
    const toast = (phone ? createAlertToast : createDeskAlerts)({
      alerts: center.alerts,
      info: (id) => center.info(id),
      open: (id) => {
        links.select('A', id, { timeStamp: performance.now(), kind: 'pointer', repeat: false });
        if (!phone) nav.request('alerts');
      },
    });
    document.body.append(toast.element);
    return () => { closed = true; offTopPrefs(); topWidgets?.dispose(); clearInterval(timer); toast.dispose(); nav.attach(null); off(); offSession(); offAccount(); offAlerts(); editor.dispose(); window.removeEventListener('hashchange', onHash); active.dispose(); palette?.dispose(); dispose(); forms?.dispose(); };
  });

  /** 手機快捷列的「提醒」：回看盤、換到提醒頁（列出最近 7 天的全部紀錄），這些算看過了。 */
  function openAlerts() {
    nav.request('alerts');
    center.alerts.markSeen();
  }

  /** 底部快捷列的「自選股」：換到自選股頁（換群組在自選股頁最上面的群組列）。 */
  function openList() {
    nav.request('list');
  }

  function toggleEditing() {
    editing = !editing;
    setEditing?.(editing);
  }

  function add() {
    if (!newType || !addPanel) return;
    const type = panelTypes.find((p) => p.id === newType);
    addPanel(newType, type?.linkable ? newLink : null);
    newType = '';
  }
</script>

<div class="app" class:app-phone={phone} data-route={route}>
  {#if phone}
  <header class="topbar phone-top">
    <span class="pt-index" aria-hidden="true"></span>
    <!-- 看得到的小標籤平常藏著；讀螢幕用的狀態另外一直在（斷線、恢復都念得到） -->
    <span class="pt-status" aria-hidden="true" data-tone={top.tone} data-device={state.device} data-source={state.source ?? 'unknown'}>
      <span class="pt-dot"></span>
      <span class="pt-text">{top.text}</span>
    </span>
    <span class="sr-only" role="status" aria-label="連線狀態">{top.text}</span>
    <span class="sr-only" role="status">{unseen > 0 ? `有 ${unseen} 則還沒看過的提醒` : ''}</span>
  </header>
  {:else}
  <header class="topbar desk-top" data-form={form}>
    <span class="dt-left">
      {#if form !== 'desk'}
        <!-- 收起、打開左欄（直放是下方那一塊），K 線佔滿；在別的頁面、編輯版面時不能按 -->
        <button type="button" class="top-icon side-toggle" disabled={!setFolded || !side.available || route !== '#/'} onclick={() => setFolded?.(!side.folded)} aria-pressed={side.folded} title={form === 'portrait' ? '收起下方' : '收起左欄'} aria-label={form === 'portrait' ? '收起下方的自選股與分頁，K 線佔滿' : '收起左欄，K 線佔滿'} use:pressHint>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2" />{#if form === 'portrait'}<path d="M3.5 13.5h17" />{:else}<path d="M9.5 5v14" />{/if}</svg>
        </button>
      {/if}
      <a class="brand" href="#/" aria-label="iStock，回看盤">
        <svg class="brand-mark" viewBox="0 0 28 28" aria-hidden="true"><path class="bm-side" d="M2.5 21.5L9.5 8.5" /><path class="bm-mid" d="M9 23L19 4.7" /><path class="bm-side" d="M17.1 22.5L22 13.5" /><circle class="bm-dot" cx="25.7" cy="6.65" r="1.85" /></svg>
        <span>iStock</span>
      </a>
      {#if pages.length}
        <nav class="dt-pages" aria-label="換頁">
          <a href="#/" aria-current={route === '#/' ? 'page' : undefined}>看盤</a>
          {#each pages as p (p.id)}<a href={pageHash(p)} aria-current={page === p ? 'page' : undefined}>{p.title}</a>{/each}
        </nav>
      {/if}
      <!-- 加權指數的位置：頂端指數模組（modules/market-index）放進來 -->
      <span class="dt-index" bind:this={topSlot}></span>
    </span>
    {#if showSearch && form !== 'portrait'}
    <button type="button" class="search-open" onclick={() => palette?.open()} aria-label="搜尋代號或股名" aria-keyshortcuts="Control+K Meta+K">
      <svg class="search-icon" viewBox="0 0 18 18" aria-hidden="true"><circle cx="7.5" cy="7.5" r="4.5" /><path d="M11 11l4 4" /></svg>
      <span class="search-text">搜尋代號或股名</span>
      <kbd class="search-key">{shortcutLabel()}</kbd>
    </button>
    {:else}
    <!-- 搜尋框藏起來時留著中間那一格：左右兩邊的位置不變 -->
    <span class="dt-search-off" aria-hidden="true"></span>
    {/if}
    <span class="dt-right">
      <span class="status pt-status" role="status" aria-label="連線狀態" data-tone={top.tone} data-device={state.device} data-source={state.source ?? 'unknown'}>
        <span class="pt-dot" aria-hidden="true"></span>
        <span class="pt-text">{top.text}</span>
        {#if top.clock}<span class="pt-clock num">{clock}</span>{/if}
      </span>
      <span class="sr-only" role="status">{unseen > 0 ? `有 ${unseen} 則還沒看過的提醒` : ''}</span>
      {#if showSearch && form === 'portrait'}
        <!-- iPad 直放：中間放不下搜尋框，收成一顆放大鏡 -->
        <button type="button" class="top-icon search-icon-open" onclick={() => palette?.open()} title="搜尋代號或股名" aria-label="搜尋代號或股名" use:pressHint>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6" /><path d="M15 15l5 5" /></svg>
        </button>
      {/if}
      {#if hasAccount}<span class="dt-eye" use:eye></span>{/if}
      <a class="top-icon settings-open" href="#/settings" title="設定" aria-label="設定" aria-current={route !== '#/' && !page ? 'page' : undefined}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 3-.7 2.3-2 .9-2.2-1.1-2 3.4 1.9 1.7v2.4l-1.9 1.7 2 3.4 2.2-1.1 2 .9.7 2.3h4l.7-2.3 2-.9 2.2 1.1 2-3.4-1.9-1.7v-2.4l1.9-1.7-2-3.4-2.2 1.1-2-.9L14 3Z" transform="translate(0 1)" /><circle cx="12" cy="12.4" r="2.65" /></svg>
      </a>
      {#if setEditing && route === '#/'}
        <!-- 鎖頭：只有圖示，滑鼠停在上面（手指按住）才出現「編輯版面」；鎖著是鎖定，點了打開成編輯版面，再點一下鎖回去 -->
        <button type="button" class="top-icon layout-lock" class:open={editing} onclick={toggleEditing} title="編輯版面" aria-label="編輯版面" aria-pressed={editing} use:pressHint>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="5" y="10.5" width="14" height="10" rx="2" />
            {#if editing}<path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 6.8-1.2" />{:else}<path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3" />{/if}
          </svg>
        </button>
      {/if}
    </span>
  </header>
  {#if addPanel && route === '#/' && editing}
    <!-- 編輯版面時頂端一行下面多一條：加面板、回到預設版面（頂端一行本身不換行，鎖頭的位置在各種寬度都一樣） -->
    <div class="edit-bar add-panel">
      <span class="edit-hint">拖分頁標籤搬動、疊成分頁；點鎖頭完成</span>
      <select bind:value={newType} aria-label="新增面板">
        <option value="">＋ 面板</option>
        {#each panelTypes.filter((p) => p.devices.includes('desktop') && (p.id !== 'trades' || tradesOn) && !groupTypes.some((g) => g.panel === p.id)) as p}
          <option value={p.id}>{p.title}</option>
        {/each}
      </select>
      <select bind:value={newLink} aria-label="連動群組">
        {#each LINK_GROUPS as g}<option value={g}>群組 {g}</option>{/each}
      </select>
      <button type="button" onclick={add} disabled={!newType}>加入</button>
      <button type="button" onclick={() => resetLayout?.()}>預設版面</button>
    </div>
  {/if}
  {/if}
  <main class="board" bind:this={board} hidden={route !== '#/'}></main>
  {#if route === '#/perf'}
    <PerfPage {center} {recorder} />
  {:else if route === '#/settings'}
    <Settings {phone} {trials} privacy={hasAccount ? privacy : undefined} hostSupportEnds={state.hostSupportEnds} />
  {:else if route === '#/about'}
    <About />
  {:else if page}
    {@const withEye = phone && hasAccount && readsAccount(page.module)}
    <div class="page-frame" class:page-corner={withEye}>
      {#key page.id}<main class="full-page" data-page={page.id} use:fullPage={page}></main>{/key}
      {#if withEye}<span class="page-eye" use:pageEye></span>{/if}
    </div>
  {/if}
  {#if phone}
  <!-- 五格一樣大：圖示加一行小字；目前的頁面只把那一格換成重點色，不加底色塊。 -->
  <nav class="tabbar" aria-label="換頁">
    <button type="button" class="tab" data-tab="list" aria-current={tab === 'list' ? 'page' : undefined} onclick={openList} aria-label="自選股">
      <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6.5h11M9 12h11M9 17.5h11" /><circle cx="4.5" cy="6.5" r="1" class="fill" /><circle cx="4.5" cy="12" r="1" class="fill" /><circle cx="4.5" cy="17.5" r="1" class="fill" /></svg>
      <span class="tab-label">自選股</span>
    </button>
    <button type="button" class="tab" data-tab="market" disabled aria-label="大盤（還沒做好）">
      <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 20.5h18" /><path d="M3.5 16l5-5.5 4 3.5 7.5-8" /></svg>
      <span class="tab-label">大盤</span>
    </button>
    {#each pages as p (p.id)}
      <a class="tab" data-tab={`page-${p.id}`} href={pageHash(p)} aria-current={page === p ? 'page' : undefined} aria-label={p.title}>
        <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 20.5h18M7 20.5v-8M12 20.5V5M17 20.5V9.5" /></svg>
        <span class="tab-label">{p.tab ?? p.title}</span>
      </a>
    {/each}
    <button type="button" class="tab" data-tab="alerts" aria-current={tab === 'alerts' ? 'page' : undefined} onclick={openAlerts} aria-label={unseen > 0 ? `到價提醒，${unseen} 則還沒看過` : '到價提醒'}>
      <span class="tab-icon-wrap">
        <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z" /><path d="M10 21a2 2 0 0 0 4 0" /></svg>
        {#if unseen > 0}<span class="tab-count num" aria-hidden="true">{unseen > 99 ? '99+' : unseen}</span>{/if}
      </span>
      <span class="tab-label">提醒</span>
    </button>
    <a class="tab" data-tab="settings" href="#/settings" aria-current={tab === 'settings' ? 'page' : undefined}>
      <svg class="tab-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m10 3-.7 2.3-2 .9-2.2-1.1-2 3.4 1.9 1.7v2.4l-1.9 1.7 2 3.4 2.2-1.1 2 .9.7 2.3h4l.7-2.3 2-.9 2.2 1.1 2-3.4-1.9-1.7v-2.4l1.9-1.7-2-3.4-2.2 1.1-2-.9L14 3Z" transform="translate(0 1)" /><circle cx="12" cy="12.4" r="2.65" /></svg>
      <span class="tab-label">設定</span>
    </a>
  </nav>
  {/if}
</div>
