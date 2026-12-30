// 自選股面板（docs/tasks/skeleton.md 5a 第 3 點）：群組切換；每一列是代號、名稱、成交價、漲跌、漲跌幅、量；真的成交、成交價變了時閃一下成交價那一格；
// 上下鍵或點一下，切換同一個連動群組的個股。滑鼠停在某一列、或用方向鍵移到某一列 💡 100 毫秒後預先載入（下一列）。
// 多群組（第一批 3b）：「編輯」時可以新增、改名、排序、刪除群組（groups.ts），每一列多出拖曳的把手與移除鈕；滑鼠直接拖列也能排序（drag.ts）。
// 設提醒（第一批 4d 第 1 點）：電腦在列上按右鍵、手機與 iPad 長按 💡 0.5 秒，跳出選單，選了打開主程式的設提醒視窗。
// 多選、移除可復原、移到／複製到、貼一串代號、排序存檔（docs/tasks/watchlist-editing.md 第 1 段）：規則在 edit-core.ts（一套核心），
// 這裡是兩層薄薄的操作：手機在編輯時每列左邊勾選圈、右邊把手、底部動作列（沒有 ×）；電腦 Ctrl／Shift 點選、Delete 鍵、右鍵選單。
// 手機（PanelContext.layout 是 phone；docs/plans/ui-design.md〈手機版（談定的樣子）〉）：每一列換成 phone.ts 的樣子（K 棒、走勢簡圖、
// 排序、往左滑看更多欄位），最上面是群組列（group-row.ts：左右滑換群組、點名稱打開群組清單、放大鏡、編輯圖示），
// 群組管理與新增個股那一排只在編輯時出現；外殼離開自選股頁時叫 command('done')。跳價改成成交價底下的細線加走勢簡圖的光環，不閃整格。
// 備註與群組摘要（第 4 段）：列上的小記號與編輯框在 note.ts（右鍵、長按的選單多一項「備註…」），摘要的算法在 summary.ts，
// 手機「自選股 ▾」的群組清單每組一行，清單開著時跟著成交更新。
// 自動群組（第 5 段）：別的模組提供的唯讀群組（WatchlistAccess.autoGroups()）排在一般群組後面；看的是自動群組時沒有勾選、把手、×、
// 新增個股那一排，不能拖曳、存排序，右鍵只剩設提醒與備註，上方一行「複製成一般群組」（auto.ts）。不認得是哪個模組提供的。
// 電腦版（docs/tasks/desktop-layout.md 第 3 段，草稿 P07）：每一列換成 desk.ts 的樣子（今天的 K 棒、股名不放代號、成交、幅度；
// 走勢簡圖、漲跌、量在「⋯」裡打開），點欄名排序、跳價只閃細線（和手機同一套）；群組那一行是群組名稱與檔數、「新增個股」、「⋯」，
// 群組清單只在編輯時出現；新增個股那一排編輯時在，平常按「新增個股」跳出來（只打一檔時列候選，suggest.ts）。排列有直式、橫式（desk-prefs.ts，每台裝置各記）：
// 橫式是同一份表格由樣式轉成每檔一欄，換排列時請版面搬到那一種的位置（PanelContext.place），這裡不碰版面。
// 畫面由這裡直接改（每個畫面最多一次，資料中心通知有變的那幾檔），不經過框架的狀態（D-004 第 3 點）。
// 這個檔在 Node 也要載得了（說明書的檢查）：最上層不碰 DOM，DOM 都在 createWatchlist 裡。
import { createLateAsk, marketTag, missedText, nameAndCode, parseCodes, pasteSummary, shownName, shownSymbol, sideName, splitCodes, titleName } from '@istock/sdk';
import type { InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';
import { canCopy, createAutoBar, createOwnPanel, isAuto, shownGroups } from './auto.ts';
import { DESK_SPARK_W, deskHead, deskRow, updateDeskRow } from './desk.ts';
import type { DeskRow } from './desk.ts';
import { createDeskMenu } from './desk-menu.ts';
import { loadPrefs, onPrefs, savePrefs, shownPrefs } from './desk-prefs.ts';
import type { DeskPrefs, PrefsStore } from './desk-prefs.ts';
import { rowDrag } from './drag.ts';
import { EditCore, isRemoveKey, itemReason, MAX_ITEMS, pickHow } from './edit-core.ts';
import type { TransferMode } from './edit-core.ts';
import { createGroupPicker, createPhoneEditBars, createUndoToast } from './edit-ui.ts';
import { createGroupRow } from './group-row.ts';
import { createGroupTools, reasonText } from './groups.ts';
import { createNoteEditor, setNoteMark } from './note.ts';
import { createNoteLine } from './note-line.ts';
import { createNoteToggle } from './note-toggle.ts';
import { createStar } from './star.ts';
import { composing, createSuggest } from './suggest.ts';
import { NAME_W, phoneHead, phoneRow, sparkWidth, updatePhoneRow } from './phone.ts';
import type { PhoneRow } from './phone.ts';
import { nextSort, sortIds } from './sort.ts';
import { groupSummary, summaryDirection, summaryText } from './summary.ts';
import type { SortKey, SortState } from './sort.ts';

/** 💡 停住多久才預先載入。 */
export const PRELOAD_DELAY_MS = 100;
/** 💡 排序中的清單多久照最新的價格重排一次（毫秒）：每筆都重排的話，列會在手指、游標底下跳來跳去。 */
export const RESORT_MS = 3000;
/** 手機股名那一欄（固定不動）的寬度：phone.ts 的 NAME_W。 */
const NAME_COL = NAME_W;
/** 💡 跳價的細線與光環留多久：閃色長短（--flash-duration）的幾倍。 */
const JUMP_TIMES = 2.5;
/** 💡 手指按住多久算長按（跳出設提醒的選單）、移動多少就不算。 */
export const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;
/** 這台裝置的 localStorage（沒有的環境是 undefined）。 */
const deviceStore = (): PrefsStore | undefined => { try { return localStorage; } catch { return undefined; } };

/** 電腦版每個面板現在的排序（面板的 key → 排序）：換排法時面板重建，建好再接著排。 */
const keptSort = new Map<string, SortState>();

interface Row {
  id: InstrumentId;
  tr: HTMLTableRowElement;
  /** 成交價格子裡的字：跳價的細線畫在字底下。 */
  last: HTMLElement;
  /** 手機的那一列（K 棒、走勢簡圖）。 */
  phone?: PhoneRow;
  /** 電腦的那一列。 */
  desk?: DeskRow;
  /** 今天的 K 棒與走勢簡圖。 */
  mini: PhoneRow['mini'];
  /** 備註的小記號。 */
  note: HTMLElement;
  lastValue: number | undefined;
  /** 閃色到什麼時候拿掉（performance.now()；0 是沒在閃）。 */
  flashUntil: number;
}

/** 閃色的長短：樣式變數 --flash-duration（主題與使用者自訂），寫成 0.4s 或 400ms；讀不懂的當 0（不閃）。 */
export function flashMs(value: string): number {
  const m = /^\s*(\d*\.?\d+)(m?s)\s*$/.exec(value);
  if (!m) return 0;
  return Math.min(5000, Number(m[1]) * (m[2] === 's' ? 1000 : 1));
}
/** 字或屬性沒變就不寫：寫一樣的字也算改了畫面，瀏覽器要重新算樣式與排版。 */
const setText = (el: HTMLElement, text: string) => { if (el.textContent !== text) el.textContent = text; };
const setData = (el: HTMLElement, key: string, value: string) => { if (el.dataset[key] !== value) el.dataset[key] = value; };

/** 新增個股那一排的 id（「新增個股」按鈕的 aria-controls）：同一頁可能有好幾個自選股面板。 */
let addRowSeq = 0;

const createWatchlist: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('wl');
  const phone = context.layout === 'phone';
  root.classList.toggle('wl-phone', phone);
  const head = document.createElement('div');
  head.className = 'wl-head';
  const bar = document.createElement('div');
  bar.className = 'wl-bar';
  const tabs = document.createElement('div');
  tabs.className = 'wl-tabs';
  tabs.setAttribute('role', 'tablist');
  // 電腦版直式的群組一行放不下時左右捲：滑鼠滾輪上下滾也能捲（橫式是一直欄，本來就上下捲）
  if (!phone) tabs.addEventListener('wheel', (e) => {
    if (horizontal() || tabs.scrollWidth <= tabs.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    tabs.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });
  const editButton = document.createElement('button');
  editButton.type = 'button';
  editButton.className = 'wl-edit';
  editButton.textContent = '編輯';
  editButton.setAttribute('aria-pressed', 'false');
  // 電腦版：群組名稱後面「新增個股」（☆ 加一個小＋：跳出新增個股那一排，加進看著的群組）與「⋯」（自選股設定）；「完成」只在編輯時出現。
  // 新增群組從「⋯ → 編輯群組與股票」進去（使用者 2026-12-17：新增群組的機會少很多）
  const quickButton = document.createElement('button');
  quickButton.type = 'button';
  quickButton.className = 'wl-plus';
  quickButton.setAttribute('aria-label', '新增個股');
  quickButton.setAttribute('aria-expanded', 'false');
  quickButton.setAttribute('aria-controls', `wl-add-${++addRowSeq}`);
  quickButton.title = '新增個股';
  quickButton.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path class="wl-plus-star" d="M6.5 1.4L8.0 5.2L12.0 5.4L8.9 8.0L9.9 11.9L6.5 9.7L3.1 11.9L4.1 8.0L1.0 5.4L5.0 5.2Z"/><path d="M13 9.8v5.4M10.3 12.5h5.4"/></svg>';
  const roomy = context.place?.roomy === true;
  const deskMenu = phone ? undefined : createDeskMenu((pick) => {
    if (pick.kind === 'edit') { setEditing(true); return; }
    if (pick.kind === 'arrange') { savePrefs(deviceStore(), { arrange: pick.value }); return; }
    // 比較寬的一塊（iPad 直放）的漲跌、成交量另外記
    const key = roomy && pick.value === 'diff' ? 'roomyDiff' : roomy && pick.value === 'volume' ? 'roomyVolume' : pick.value;
    savePrefs(deviceStore(), { [key]: !prefs[pick.value] });
  });
  bar.append(tabs, ...(phone ? [] : [quickButton, deskMenu!.button]), editButton);
  const form = document.createElement('form');
  form.className = 'wl-add';
  form.id = `wl-add-${addRowSeq}`;
  const input = document.createElement('input');
  input.placeholder = '代號(可貼一串)';
  input.setAttribute('aria-label', '新增個股的代號');
  input.autocomplete = 'off';
  const addButton = document.createElement('button');
  addButton.type = 'submit';
  addButton.textContent = '新增個股';
  const note = document.createElement('span');
  note.className = 'wl-note';
  note.setAttribute('role', 'status');
  // 貼上一串代號時：認得幾檔、不認得哪些、幾檔已經在群組裡（第 1 段第 5 點）
  const preview = document.createElement('span');
  preview.className = 'wl-paste';
  preview.hidden = true;
  /** 這一檔在看著的群組裡（照資料，不照畫面上的標籤）。 */
  const inGroup = (id: InstrumentId) => !!context.watchlist.groups().find((g) => g.id === groupId)?.items.includes(id);
  // 候選清單（只打一檔時）、預覽與結果都在輸入那一排下面，各自一整行；沒有字時不佔位置（使用者 2026-12-17）
  const suggest = createSuggest(input, {
    search: (q, limit) => context.data.search(q, limit),
    serverList: context.data.serverList,
    resolve: (code) => context.watchlist.resolve(code),
    say: (text) => { note.textContent = text; },
    has: (id) => inGroup(id),
    pick: (id) => { void addPicked(id); },
  });
  form.append(input, addButton, suggest.element, preview, note);
  const tools = createGroupTools(context, {
    current: () => groupId,
    show: (id) => { groupId = id; context.watchlist.setCurrent(id); renderTabs(); renderRows(); },
    say: (text) => { note.textContent = text; },
    shown: () => note.textContent ?? '',
  });
  // ---- 編輯的核心（edit-core.ts）與共用的畫面零件 ----
  const toast = createUndoToast();
  const message = document.createElement('p');
  message.className = 'wl-message';
  message.setAttribute('role', 'status');
  message.hidden = true;
  let messageTimer: ReturnType<typeof setTimeout> | undefined;
  /** 💡 結果的那一句留多久。 */
  const MESSAGE_MS = 8000;
  const say = (text: string) => {
    clearTimeout(messageTimer);
    message.textContent = text;
    message.hidden = !text;
    if (text) messageTimer = setTimeout(() => { message.hidden = true; message.textContent = ''; }, MESSAGE_MS);
  };
  const picker = createGroupPicker(context.watchlist, phone);
  const noteEditor = createNoteEditor(context.watchlist, phone);
  const core = new EditCore(context.watchlist, {
    group: () => rowsGroup,
    order: () => rows.map((r) => r.id),
    selectionChanged: () => renderPicks(),
    offer: (offer) => toast.show(offer),
    say,
    busy: () => renderPicks(),
  });
  const transfer = async (mode: TransferMode) => {
    const ids = core.selected();
    if (!ids.length || core.busy) return;
    const to = await picker.pick(mode, rowsGroup, ids.length);
    if (to && !disposed) await core.transfer(mode, to, ids);
  };
  const phoneBars = phone ? createPhoneEditBars({
    clear: () => core.clear(),
    all: () => core.selectAll(),
    remove: () => { core.remove(); },
    transfer: (mode) => { void transfer(mode); },
  }) : undefined;
  const autoBar = createAutoBar(context.watchlist, {
    copied: (id) => { groupId = id; context.watchlist.setCurrent(id); core.clear(); renderTabs(); scroller.scrollTop = 0; renderRows(); },
    say: (text) => say(text),
  });
  head.append(...(phoneBars ? [phoneBars.top] : []), bar, tools.manager, form, tools.banner);
  const scroller = document.createElement('div');
  scroller.className = 'wl-scroll';
  scroller.tabIndex = 0;
  scroller.dataset.keys = '1';
  scroller.setAttribute('aria-label', '自選股（上下鍵切換）');
  const table = document.createElement('table');
  table.className = 'wl-table';
  // 換排法（iPad 轉向、直式橫式）時面板會重建：排序到一半的留著（只活在這一頁，重新整理就回原本的順序）
  let sort: SortState = phone ? undefined : keptSort.get(context.key);
  const onSort = (key: SortKey) => { sort = nextSort(sort, key); if (!phone) keptSort.set(context.key, sort); head2.setSort(sort); scroller.scrollTop = 0; if (!phone) scroller.scrollLeft = 0; reorder(); renderSortBar(); };
  // 表頭：手機照草稿 P04（phone.ts）、電腦照草稿 P07（desk.ts），都能點欄名排序
  const head2 = phone ? phoneHead(onSort) : deskHead(onSort, roomy ? { volume: '總量' } : {});
  if (sort) head2.setSort(sort);
  table.classList.add(phone ? 'wl-phone-table' : 'wl-desk-table');
  const thead = document.createElement('thead');
  thead.append(head2.row);
  table.append(thead);
  const body = document.createElement('tbody');
  table.append(body);
  // 手機：欄位區往左滑時，表頭下緣那條線上亮的一段標出看到哪裡（股名那一欄固定，不算）
  const hbar = document.createElement('div');
  hbar.className = 'wl-hbar';
  hbar.setAttribute('aria-hidden', 'true');
  const thumb = document.createElement('div');
  thumb.className = 'wl-hbar-thumb';
  hbar.append(thumb);
  const empty = document.createElement('p');
  empty.className = 'wl-empty';
  empty.textContent = phone ? '還沒有自選股：點右上角的編輯圖示加入。' : `還沒有自選股：用上面的搜尋${window.matchMedia('(pointer: coarse)').matches ? '' : '（Ctrl+K）'}加入。`;
  scroller.append(table, empty);
  // 手機排序中：「存成這個順序」把畫面上的順序存成群組的順序（第 1 段第 6 點）
  const sortBar = document.createElement('div');
  sortBar.className = 'wl-sortbar';
  sortBar.hidden = true;
  const sortText = document.createElement('span');
  sortText.className = 'wl-sortbar-text';
  const saveSort = document.createElement('button');
  saveSort.type = 'button';
  saveSort.className = 'wl-save-sort';
  saveSort.textContent = '存成這個順序';
  sortBar.append(sortText, saveSort);
  // 電腦版：排序中的「存成這個順序」在清單下面一行，沒在排序時那一行不出現
  // （原本寫「↑ ↓ 換檔」，草稿 P10 拿掉，鍵盤照樣能換）
  const keys = document.createElement('div');
  keys.className = 'wl-keys';
  keys.append(sortBar);
  // 有自己面板的自動群組（例如庫存）：清單那一塊讓出來，主程式把那個面板放進 own（auto.ts 的 createOwnPanel）
  const own = createOwnPanel((id, element) => context.mountGroup?.(id, element, groupRow?.corner));
  const foot = document.createElement('div');
  foot.className = 'wl-foot';
  foot.append(message, toast.element, ...(phoneBars ? [phoneBars.bottom] : []));
  // 自動群組那一行放在表頭外面：手機不在編輯時表頭整個藏起來，這一行照樣看得到
  root.append(head, autoBar.element, ...(phone ? [sortBar] : []), scroller, own.element, ...(phone ? [] : [keys]), foot);
  if (phone) root.append(hbar);
  /** 換到某一組（群組列、群組清單、電腦版的群組名稱都走這裡）。 */
  const showGroup = (id: string) => {
    groupId = id;
    context.watchlist.setCurrent(id);
    core.clear();
    renderTabs();
    scroller.scrollTop = 0;
    renderRows();
  };
  // 手機最上面的群組列（group-row.ts）
  const groupRow = phone ? createGroupRow({
    list: () => openGroups(),
    step: (dir) => {
      const groups = shownGroups(context.watchlist);
      const next = groups[groups.findIndex((g) => g.id === groupId) + dir];
      if (!next) return false;
      showGroup(next.id);
      return true;
    },
    edit: () => setEditing(true),
    done: () => setEditing(false),
    ...(context.search ? { search: context.search } : {}),
    moving: () => [autoBar.element, sortBar, scroller, own.element],
  }) : undefined;
  if (groupRow) root.prepend(groupRow.element);

  let groupId: string | undefined;
  // ---- 電腦版的設定：排列與要顯示的欄位（desk-prefs.ts，每台裝置各記；同一頁的自選股面板一起換）----
  let prefs: DeskPrefs = shownPrefs(loadPrefs(phone ? undefined : deviceStore()), roomy);
  /** 橫式：版面有給位置接口（電腦版）才換得了。 */
  const horizontal = () => !phone && !!context.place && prefs.arrange === 'h';
  deskMenu?.canArrange(!!context.place);
  const applyPrefs = (next: DeskPrefs, first: boolean) => {
    const before = prefs;
    prefs = next;
    root.classList.toggle('wl-h', horizontal());
    root.classList.toggle('wl-roomy', roomy);
    root.classList.toggle('wl-col-spark', !phone && prefs.spark);
    root.classList.toggle('wl-col-diff', !phone && prefs.diff);
    root.classList.toggle('wl-col-vol', !phone && prefs.volume);
    // 股名以外打開的欄加起來的寬度（style.css 的 .wl-desk-table）：成交 70（放得下 5 位數加兩位小數）、幅度 64，走勢 72、漲跌 56、量 70（指數寫「3,457億」）
    if (!phone) root.style.setProperty('--wl-cols-w', `${70 + 64 + (prefs.spark ? 72 : 0) + (prefs.diff ? (roomy ? 68 : 56) : 0) + (prefs.volume ? 70 : 0)}px`);
    deskMenu?.render(prefs);
    // 換到那一種排列的位置（已經在那裡的版面不動）
    context.place?.shape(horizontal() ? 'wide' : 'tall');
    if (first) return;
    // 打開走勢簡圖：重畫列，捲到畫面附近的才去拿今天的分時
    if (before.spark !== prefs.spark) renderRows();
    else if (before.arrange !== prefs.arrange) highlight(true);
  };
  const offPrefs = phone ? () => {} : onPrefs((p) => applyPrefs(shownPrefs(p, roomy), false));
  const viewer = context.watchlist.viewer();
  // 面板被藏起來（手機切到個股頁、電腦切到設定頁：外層 display:none，大小變 0）時告訴主程式沒在看（自選股第 2 段，審查 R3）
  const shown = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
    const box = entries.at(-1)?.contentRect;
    if (box) viewer.setVisible(box.width > 0 || box.height > 0);
  }) : undefined;
  // 一開始就照現在看不看得到（直接開設定頁時外層已經藏起來，不先報在看：第 2 輪 R3）；還沒放進頁面的當成看不到，等 ResizeObserver 報
  viewer.setVisible(root.getClientRects().length > 0);
  shown?.observe(root);
  /** 編輯時每秒重寫一次群組的即時狀態（伺服器分名額會一直變）。 */
  let liveTimer: ReturnType<typeof setInterval> | undefined;
  /** 畫面上這些列是哪個群組、哪一版（拖曳排序、移除用這個，不用會變的 groupId；審查 S1）。 */
  let rowsGroup: string | undefined;
  /** 畫面上的是自動群組（第 5 段）：唯讀。 */
  let rowsAuto = false;
  let groupRevision = 0;
  let editing = false;
  /** 電腦版平常（不在編輯）按「新增個股」跳出的那一排開著。 */
  let quick = false;
  /** 正在拖的時候清單變了：放開之後再重畫。 */
  let renderLater = false;
  let disposed = false;
  let rows: Row[] = [];
  /** 手機：看列有沒有捲到畫面附近（到了才拿今天的分時）。 */
  let seen: IntersectionObserver | undefined;
  /** 手機：走勢簡圖的寬度（跟著畫面寬度）。 */
  let sparkW = 0;
  let selected: InstrumentId | undefined;
  let unwatch = () => {};
  let preloadTimer: ReturnType<typeof setTimeout> | undefined;
  let lastDirection = 1;
  // 閃色的長短跟著樣式變數：外殼換主題、使用者自訂時改 <html> 的 data-theme 與 style，那時才重讀（不在每一筆成交時讀樣式）。
  // 系統設了「減少動態效果」就不閃。
  const motion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : undefined;
  const readFlash = () => (motion?.matches ? 0 : flashMs(getComputedStyle(document.documentElement).getPropertyValue('--flash-duration')));
  const onMotion = () => { flashFor = readFlash(); };
  motion?.addEventListener('change', onMotion);
  let flashFor = readFlash();
  const flashing = new Set<Row>();
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const stopFlash = (row: Row) => {
    row.last.classList.remove('jump-up', 'jump-down');
    row.mini.halo(false);
    row.flashUntil = 0;
    flashing.delete(row);
  };
  /** 時間到的拿掉；還有在閃的，排到最早到期的那一個。 */
  const sweepFlash = () => {
    flashTimer = undefined;
    const now = performance.now();
    let next = Infinity;
    for (const row of flashing) {
      if (row.flashUntil <= now + 4) stopFlash(row);
      else next = Math.min(next, row.flashUntil);
    }
    if (next !== Infinity) flashTimer = setTimeout(sweepFlash, next - now);
  };
  // 分頁或 App 在背景時畫面不更新，回來時先畫的是背景期間累積的變化，不是剛成交：回到前景的 0.5 秒內不閃
  // （第二、三輪審查；iPhone 回前景時積著的訊息可能分好幾個畫面才處理完，用一段時間而不是只擋第一批）。
  const QUIET_AFTER_VISIBLE_MS = 500;
  let quietUntil = 0;
  const onVisibility = () => { if (!document.hidden) quietUntil = performance.now() + QUIET_AFTER_VISIBLE_MS; };
  document.addEventListener('visibilitychange', onVisibility);
  const themeWatcher = new MutationObserver(() => { flashFor = readFlash(); });
  themeWatcher.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });

  const renderTabs = () => {
    const groups = shownGroups(context.watchlist);
    // 預設落在一般群組（還沒有一般群組時不選自動群組：要看得到新增個股那一排，加了才建第一個群組；第 5 段）
    if (!groups.some((g) => g.id === groupId)) groupId = context.watchlist.current() ?? context.watchlist.groups()[0]?.id;
    tabs.replaceChildren(...groups.map((g) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(g.id === groupId));
      b.textContent = g.name;
      if (isAuto(g)) { b.classList.add('wl-tab-auto'); b.title = '自動更新的群組'; }
      b.addEventListener('click', () => showGroup(g.id));
      return b;
    }));
    const at = groups.findIndex((g) => g.id === groupId);
    groupRow?.render(groups[at]?.name ?? '自選股', Math.max(0, at), groups.length);
    // 電腦版群組放不下時那一行可以捲（第 3 段第 1 輪查核 M1）：選著的那一組捲進來看得到
    // （自己算捲多少，不用 scrollIntoView：那會連外面的版面一起捲）
    const chosen = phone ? null : tabs.querySelector<HTMLElement>('[aria-selected="true"]');
    if (chosen) {
      const r = chosen.getBoundingClientRect();
      // 直式捲群組那一行；橫式群組是一直欄，捲的是左邊那一欄
      const box = horizontal() ? head : tabs;
      const t = box.getBoundingClientRect();
      if (r.left < t.left) box.scrollLeft -= t.left - r.left; else if (r.right > t.right) box.scrollLeft += r.right - t.right;
      if (r.top < t.top) box.scrollTop -= t.top - r.top; else if (r.bottom > t.bottom) box.scrollTop += r.bottom - t.bottom;
    }
    tools.render();
    if (editing) requestAnimationFrame(fitEditing);
  };

  /** 有等待中（啟用、還沒觸發）的到價提醒的那幾檔：手機在代號旁邊、電腦在股名旁邊畫小鈴鐺。 */
  let alerted = new Set<InstrumentId>();
  const readAlerts = () => { alerted = new Set(context.alerts.list().filter((a) => a.enabled).map((a) => a.instrument)); };
  readAlerts();

  const update = (row: Row, flash: boolean) => {
    const q = context.data.quote(row.id);
    // 代號照商品清單（清單比自選股晚到時，到了才是 TAIEX；第 3 輪 M1）
    const info = context.data.info(row.id);
    const symbol = shownSymbol(row.id, info);
    const name = titleName(row.id, q, info);
    if (row.phone) updatePhoneRow(row.phone, q, alerted.has(row.id), sideName(row.id, info), name);
    // 電腦版的台股不寫代號；美股只看英文名認不出來，下面多一行小字寫代號
    else updateDeskRow(row.desk!, q, alerted.has(row.id), symbol, roomy, marketTag(row.id) ? { name, code: sideName(row.id, info) } : undefined);
    // 跳價（手機與電腦一樣，第一批第 5 段、電腦版第 3 段）：只在真的成交（即時推來的逐筆或由成交算出的快照，不是開 App、
    // 重新連上時重拿的整份，不是試撮）、成交價變了時；成交價底下一條細線、走勢簡圖的圓點加光環，過一下拿掉。
    // 自選股大多沒訂逐筆（fromSnapshot），價格靠伺服器由成交算出、即時推來的快照，照樣要閃（審查 S1）。
    if (flash && flashFor > 0 && q?.live && q.streamed && !q.trial && q.last !== undefined && row.lastValue !== undefined && q.last !== row.lastValue) {
      const up = q.last > row.lastValue;
      row.last.classList.toggle('jump-up', up);
      row.last.classList.toggle('jump-down', !up);
      row.mini.halo(true);
      const ms = flashFor * JUMP_TIMES;
      row.flashUntil = performance.now() + ms;
      flashing.add(row);
      if (flashTimer === undefined) flashTimer = setTimeout(sweepFlash, ms);
    }
    row.lastValue = q?.last;
  };

  /** 畫面上的順序告訴主程式（手機個股頁的換檔列照這個換上一檔、下一檔）。 */
  const reportOrder = () => { if (rowsGroup) context.watchlist.setShownOrder(rowsGroup, rows.map((r) => r.id)); };
  const renderRows = () => {
    if (drag.active()) { renderLater = true; return; }
    // 焦點在某一列的 ↑↓（按了之後伺服器的新順序回來、整個重畫）：重畫後放回同一檔的同一個按鈕，可以接著按（第 2 輪查核 S5）
    const focused = document.activeElement as HTMLElement | null;
    const refocus = focused && body.contains(focused) && focused.closest('.wl-move-cell')
      ? { id: focused.closest('tr')?.getAttribute('data-instrument'), cls: focused.className } : undefined;
    unwatch();
    for (const r of flashing) stopFlash(r);
    for (const r of rows) r.mini.dispose();
    seen?.disconnect();
    shownSignature = rowsSignature();
    const group = shownGroups(context.watchlist).find((g) => g.id === groupId);
    // 換了群組：等著的移到現在送（換到目標群組時看得到剛移過去的）
    if (rowsGroup !== undefined && group?.id !== rowsGroup) core.groupChanged();
    rowsGroup = group?.id;
    rowsAuto = isAuto(group);
    // 看的群組變成自動群組（別處換了、同步）：跳出來的那一排收起來
    if (rowsAuto) setQuick(false);
    root.classList.toggle('wl-auto', rowsAuto);
    autoBar.render(canCopy(group) ? group : undefined);
    const owned = own.show(group);
    root.classList.toggle('wl-own-on', owned);
    groupRow?.setOwned(owned);
    // 自動群組不能選取（移除、移到都不行）
    if (rowsAuto && core.selection.size) core.clear();
    // 告訴主程式這個面板在看哪一組：只訂這一組、伺服器把它排在即時名額的前面（自選股第 2 段）
    viewer.show(rowsGroup);
    groupRevision = group?.revision ?? 0;
    const ids = group ? [...group.items] : [];
    rows = ids.map((id) => {
      let row: Row;
      let tr: HTMLTableRowElement;
      const cell = (cls = '') => { const td = document.createElement('td'); td.className = cls; tr.append(td); return td; };
      if (phone) {
        const p = phoneRow(id, sideName(id, context.data.info(id)), (x) => context.data.intraday(x));
        tr = p.tr;
        p.mini.resize(sparkW);
        row = { id, tr, last: p.last, phone: p, mini: p.mini, note: p.note, lastValue: undefined, flashUntil: 0 };
      } else {
        const d = deskRow(id, (x) => context.data.intraday(x));
        tr = d.tr;
        if (prefs.spark) d.mini.resize(DESK_SPARK_W);
        row = { id, tr, last: d.last, desk: d, mini: d.mini, note: d.note, lastValue: undefined, flashUntil: 0 };
      }
      setNoteMark(row.note, context.watchlist.note(id));
      const code = shownSymbol(id, context.data.info(id));
      if (phone && !rowsAuto) {
        // 手機：編輯時最左邊的勾選圈（拿掉 ×；✅ 使用者 2026-12-12）
        const checkCell = document.createElement('td');
        checkCell.className = 'wl-edit-cell wl-check-cell';
        const check = document.createElement('button');
        check.type = 'button';
        check.className = 'wl-check';
        check.setAttribute('role', 'checkbox');
        check.setAttribute('aria-checked', 'false');
        check.setAttribute('aria-label', `選取 ${code}`);
        check.addEventListener('click', () => core.pick(id, 'toggle'));
        checkCell.append(check);
        tr.prepend(checkCell);
      }
      // 自動群組（第 5 段）沒有把手與 ×
      const handle = rowsAuto ? undefined : cell('wl-edit-cell wl-handle');
      if (handle) {
        handle.textContent = '≡';
        handle.setAttribute('aria-label', `拖曳排序 ${code}`);
      }
      if (!phone && !rowsAuto) {
        // 電腦、iPad：編輯時每列一組往前、往後移的按鈕（使用者 2026-12-14：像群組一樣用滑鼠點；拖曳照樣可以）
        const moveCell = cell('wl-edit-cell wl-move-cell');
        const wide = horizontal();
        for (const [delta, text, label] of [[-1, wide ? '←' : '↑', '往前移'], [1, wide ? '→' : '↓', '往後移']] as const) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = delta < 0 ? 'wl-move-up' : 'wl-move-down';
          b.textContent = text;
          b.setAttribute('aria-label', `${label} ${code}`);
          b.addEventListener('click', () => moveBy(id, delta, b));
          moveCell.append(b);
        }
        // 電腦、iPad：編輯時的 ×，一樣 10 秒內可以復原
        const removeCell = cell('wl-edit-cell');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'wl-remove';
        remove.textContent = '×';
        remove.setAttribute('aria-label', `從這個群組移除 ${code}`);
        remove.addEventListener('click', () => { core.remove([id]); });
        removeCell.append(remove);
      }
      tr.addEventListener('pointerup', (e) => {
        if (e.button !== 0 || (e.target as Element).closest('.wl-edit-cell')) return;
        // 長按跳出了選單：放開的這一下不算點一下（不切換個股）
        if (pressed) { pressed = false; return; }
        // 這一下是點選單外面把選單關掉的：不算點一下（審查 S9）
        if (dismissPointer === e.pointerId) { dismissPointer = undefined; return; }
        // 手機編輯時：點一列是勾選或取消（和點勾選圈一樣），不換到個股頁
        if (phone && editing && !rowsAuto) { core.pick(id, 'toggle'); return; }
        // 電腦：Ctrl（⌘）點選加減一檔、Shift 點選選一段，不切換個股；單點只選這一檔，照常切換（自動群組不選取，點了就切換）
        if (!phone && !rowsAuto) {
          const how = pickHow(e);
          core.pick(id, how);
          if (how !== 'only') return;
        }
        choose(id, { timeStamp: e.timeStamp, kind: 'pointer', repeat: false });
      });
      tr.addEventListener('contextmenu', (e) => {
        if ((e.target as Element).closest('.wl-edit-cell')) return;
        e.preventDefault();
        openMenu(id, e.clientX, e.clientY);
      });
      tr.addEventListener('pointerdown', (e) => {
        // 編輯時也能長按設提醒（規格第 1 段：長按維持設提醒；獨立查核第 1 輪建議 3）；勾選圈與把手不算
        if (e.pointerType === 'mouse' || (e.target as Element).closest('.wl-edit-cell')) return;
        startPress(id, e);
      });
      tr.addEventListener('pointerenter', () => schedulePreload(id));
      tr.addEventListener('pointerleave', () => clearTimeout(preloadTimer));
      update(row, false);
      return row;
    });
    // 排序中的照排序排（編輯時照群組存的順序，拖曳排序才對得上）
    if (sort && !editing) {
      const byId = new Map(rows.map((r) => [r.id, r]));
      rows = sortIds(ids, sort, (x) => context.data.quote(x), (x) => shownSymbol(x, context.data.info(x))).map((x) => byId.get(x)!);
    }
    body.replaceChildren(...rows.map((r) => r.tr));
    reportOrder();
    markEnds();
    if (refocus) rows.find((r) => r.id === refocus.id)?.tr.querySelector<HTMLElement>(`.${refocus.cls}`)?.focus({ preventScroll: true });
    // 有走勢簡圖的（手機、電腦打開了走勢簡圖）：列捲到畫面附近才去拿今天的分時（自選股很長時不一次拿幾百檔）
    if ((phone || prefs.spark) && typeof IntersectionObserver === 'function') {
      const byTr = new Map(rows.map((r) => [r.tr as Element, r]));
      seen = new IntersectionObserver((entries) => {
        for (const e of entries) if (e.isIntersecting) byTr.get(e.target)?.mini.load();
      }, { root: scroller, rootMargin: phone ? '200px 0px' : '200px' });
      for (const r of rows) seen.observe(r.tr);
    }
    empty.hidden = rows.length > 0;
    // 重畫（排序、移除、另一台的變動）只更新選取的樣式、不捲動：整理長清單時不會每動一次就被捲回選取的那一列（審查 M2）
    highlight(false);
    core.sync();
    renderPicks();
    renderSortBar();
    const byId = new Map(rows.map((r) => [r.id, r]));
    unwatch = context.data.watch(ids, (changed) => {
      const flash = !document.hidden && performance.now() >= quietUntil;
      for (const id of changed) { const r = byId.get(id); if (r) update(r, flash); }
    });
  };

  // ---- 右鍵、長按的選單 ----
  const menu = document.createElement('div');
  menu.className = 'wl-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  const menuItem = (text: string, cls: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.setAttribute('role', 'menuitem');
    b.textContent = text;
    menu.append(b);
    return b;
  };
  const menuAlert = menuItem('設提醒', 'wl-menu-alert');
  const menuNote = menuItem('備註…', 'wl-menu-note');
  // 電腦的右鍵選單多三項（照選了的那幾檔）；手機長按維持只有設提醒（✅ 使用者 2026-12-12）；移除放最下面，不容易按錯（使用者 2026-12-28）
  const menuMove = phone ? undefined : menuItem('移到…', 'wl-menu-move');
  const menuCopy = phone ? undefined : menuItem('複製到…', 'wl-menu-copy');
  const menuRemove = phone ? undefined : menuItem('移除', 'wl-menu-remove');
  document.body.append(menu);
  let menuFor: InstrumentId | undefined;
  /** 這一次按下去已經長按出選單了。 */
  let pressed = false;
  let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number; pointer: number } | undefined;
  /** 點選單外面關掉選單的那一下（放開時不切換個股）。 */
  let dismissPointer: number | undefined;
  /** 選單打開時自選股捲到哪裡：捲動了才關（打開前把列捲進畫面的那一下不算）。 */
  let menuScroll = 0;
  const closeMenu = () => { menu.hidden = true; menuFor = undefined; };
  const openMenu = (id: InstrumentId, x: number, y: number) => {
    // 電腦：在沒選到的列上按右鍵或長按（觸控），先改成只選那一檔：選單的移除、移到照選了的那幾檔（獨立查核第 2 輪 6）
    if (!phone && !rowsAuto && !core.selection.has(id)) core.pick(id, 'only');
    menuFor = id;
    // 自動群組（第 5 段）：只剩設提醒與備註
    for (const b of [menuRemove, menuMove, menuCopy]) if (b) b.hidden = rowsAuto;
    menuAlert.setAttribute('aria-label', `設 ${shownSymbol(id, context.data.info(id))} 的提醒`);
    menuNote.setAttribute('aria-label', `寫 ${shownSymbol(id, context.data.info(id))} 的備註`);
    const n = core.selection.size;
    if (menuRemove) menuRemove.textContent = n > 1 ? `移除 ${n} 檔` : '移除';
    for (const b of [menuRemove, menuMove, menuCopy]) if (b) b.disabled = core.busy || !n;
    menu.hidden = false;
    menuScroll = scroller.scrollTop;
    // 放在按的地方，超出畫面就往回收
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    menu.style.left = `${Math.max(0, Math.min(x, innerWidth - w - 4))}px`;
    menu.style.top = `${Math.max(0, Math.min(y, innerHeight - h - 4))}px`;
    menuAlert.focus();
  };
  const cancelPress = () => { if (press) { clearTimeout(press.timer); press = undefined; } };
  const startPress = (id: InstrumentId, e: PointerEvent) => {
    cancelPress();
    pressed = false;
    const at = { x: e.clientX, y: e.clientY };
    press = { x: at.x, y: at.y, pointer: e.pointerId, timer: setTimeout(() => { press = undefined; pressed = true; openMenu(id, at.x, at.y); }, LONG_PRESS_MS) };
  };
  const onMove = (e: PointerEvent) => {
    if (press && e.pointerId === press.pointer && Math.hypot(e.clientX - press.x, e.clientY - press.y) > LONG_PRESS_SLOP_PX) cancelPress();
  };
  const onUp = (e: PointerEvent) => { if (press && e.pointerId === press.pointer) cancelPress(); };
  const onOutside = (e: PointerEvent) => {
    if (menu.hidden) { dismissPointer = undefined; return; }
    if (!menu.contains(e.target as Node)) { dismissPointer = e.pointerId; closeMenu(); }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || menu.hidden) return;
    // 焦點還給自選股：上下鍵馬上能用（審查 S7）
    const inside = menu.contains(document.activeElement);
    closeMenu();
    if (inside) scroller.focus({ preventScroll: true });
  };
  const onScroll = () => { if (!menu.hidden && Math.abs(scroller.scrollTop - menuScroll) > 4) closeMenu(); };
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onUp, true);
  window.addEventListener('pointerdown', onOutside, true);
  scroller.addEventListener('scroll', onScroll);
  window.addEventListener('keydown', onKey, true);
  menuAlert.addEventListener('click', () => {
    const id = menuFor;
    closeMenu();
    if (id) context.alerts.openEditor(id);
  });
  menuNote.addEventListener('click', () => {
    const id = menuFor;
    closeMenu();
    if (!id) return;
    const name = context.data.quote(id)?.name;
    const code = shownSymbol(id, context.data.info(id));
    void noteEditor.open(id, nameAndCode(name, code)).then(() => { if (!phone) scroller.focus({ preventScroll: true }); });
  });
  menuRemove?.addEventListener('click', () => { closeMenu(); core.remove(); scroller.focus({ preventScroll: true }); });
  menuMove?.addEventListener('click', () => { closeMenu(); void transfer('move'); });
  menuCopy?.addEventListener('click', () => { closeMenu(); void transfer('copy'); });
  // 長按時不要跳出系統的選字與放大鏡（iPhone）
  body.addEventListener('selectstart', (e) => { if (press || pressed) e.preventDefault(); });

  /** 勾選（手機）、選了的列的樣式（電腦），與手機的兩列。 */
  function renderPicks(): void {
    for (const r of rows) {
      const on = core.selection.has(r.id);
      r.tr.classList.toggle('picked', on);
      const check = phone ? r.tr.querySelector('.wl-check') : null;
      if (check && check.getAttribute('aria-checked') !== String(on)) check.setAttribute('aria-checked', String(on));
    }
    phoneBars?.render(editing && !rowsAuto ? core.selection.size : 0, rows.length, core.busy);
    root.classList.toggle('wl-multi', core.selection.size > 1);
  }
  const SORT_NAMES: Record<SortKey, string> = { symbol: '代號', name: '股名', last: '成交', pct: '幅度', diff: '漲跌', volume: '成交量' };
  /** 手機排序中、不在編輯：「照幅度由大到小・存成這個順序」。 */
  function renderSortBar(): void {
    // 電腦版只放「存成這個順序」（排的是哪一欄，表頭那一欄的重點色與三角形看得到）
    const on = !!sort && !editing && rows.length > 1 && !rowsAuto;
    sortBar.hidden = !on;
    if (on && sort) sortText.textContent = `照${SORT_NAMES[sort.key]}${sort.dir === 'desc' ? '由大到小' : '由小到大'}`;
  }
  saveSort.addEventListener('click', () => {
    if (!sort || !rowsGroup || rowsAuto) return;
    saveSort.disabled = true;
    const order = rows.map((r) => r.id);
    void core.saveOrder(order, groupRevision).then((r) => {
      saveSort.disabled = false;
      // 存好了：群組的順序就是畫面上的順序，排序回到預設（表頭不再標著排序中）
      if (r.ok && !disposed) { sort = undefined; keptSort.delete(context.key); head2?.setSort(sort); renderSortBar(); }
    });
  });

  const highlight = (scroll: boolean) => {
    for (const r of rows) {
      const on = r.id === selected;
      r.tr.classList.toggle('selected', on);
      if (on) r.tr.setAttribute('aria-selected', 'true'); else r.tr.removeAttribute('aria-selected');
    }
    // 只捲自選股自己的捲軸（上下）：用 scrollIntoView 的話，外面能左右捲的版面（手機的單欄）也會被捲回自選股這一頁。
    const tr = scroll ? rows.find((r) => r.id === selected)?.tr : undefined;
    if (tr && horizontal()) {
      // 橫式：每檔一欄，左右捲（左邊固定的欄名那一欄不算）
      const label = table.tHead?.rows[0]?.getBoundingClientRect().width ?? 0;
      const left = tr.offsetLeft - label;
      const right = tr.offsetLeft + tr.offsetWidth;
      if (left < scroller.scrollLeft) scroller.scrollLeft = left;
      else if (right > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = right - scroller.clientWidth;
    } else if (tr) {
      const top = tr.offsetTop - (table.tHead?.offsetHeight ?? 0);
      const bottom = tr.offsetTop + tr.offsetHeight;
      if (top < scroller.scrollTop) scroller.scrollTop = top;
      else if (bottom > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = bottom - scroller.clientHeight;
    }
  };

  const schedulePreload = (id: InstrumentId) => {
    clearTimeout(preloadTimer);
    preloadTimer = setTimeout(() => context.preload(id), PRELOAD_DELAY_MS);
  };

  const choose = (id: InstrumentId, input: { timeStamp: number; kind: 'key' | 'pointer'; repeat: boolean }) => {
    context.select(id, input);
    // 方向鍵：停在這一列 100 毫秒後，先抓同一個方向的下一列。
    if (input.kind === 'key') {
      const i = rows.findIndex((r) => r.id === id);
      const next = rows[(i + lastDirection + rows.length) % rows.length];
      if (next) schedulePreload(next.id);
    }
  };

  scroller.addEventListener('keydown', (e) => {
    // 電腦：Delete 移除選了的那幾檔（10 秒內可以復原）、Esc 取消選取
    if (!phone && !rowsAuto && isRemoveKey(e) && core.selection.size) { e.preventDefault(); core.remove(); return; }
    if (!phone && e.key === 'Escape' && core.selection.size) { e.preventDefault(); core.clear(); return; }
    // 橫式另外可以用左右鍵（每檔一欄，左右排）
    const across = horizontal() && (e.key === 'ArrowLeft' || e.key === 'ArrowRight');
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && !across) return;
    e.preventDefault();
    if (!rows.length) return;
    lastDirection = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
    const i = rows.findIndex((r) => r.id === selected);
    const next = rows[i < 0 ? 0 : (i + lastDirection + rows.length) % rows.length]!;
    // 方向鍵換到的那一檔就是選了的那一檔（之後按 Delete 移除的是看得到的這一檔）
    if (!phone && !rowsAuto) core.pick(next.id, 'only');
    choose(next.id, { timeStamp: e.timeStamp, kind: 'key', repeat: e.repeat });
  });

  /** 輸入框裡有兩個以上的代號：先列出認得幾檔、不認得哪些、幾檔已經在群組裡，按「新增 N 檔」才送（第 1 段第 5 點）。 */
  const pasted = (target = groupId) => {
    const codes = splitCodes(input.value);
    if (codes.length < 2) return undefined;
    const group = context.watchlist.groups().find((g) => g.id === target);
    return parseCodes(input.value, (c) => context.watchlist.resolve(c), new Set(group?.items ?? []));
  };
  /** 一串代號裡手上不認得的，停一下問伺服器（清單留在伺服器的市場，美股）。 */
  const codesAsk = createLateAsk();
  /** 沒問到（連不上）時要寫的那一句；加完也留著，不說成「不認得」。 */
  let codesMissed = '';
  const askCodes = () => {
    codesMissed = '';
    const r = pasted();
    const { serverList } = context.data;
    if (!r?.unknown.length || !serverList?.markets().length) { codesAsk.cancel(); return; }
    codesAsk.ask(async () => { await serverList.lookup(r.unknown); return true; }, (ok) => {
      if (!ok) codesMissed = note.textContent = missedText(serverList);
      renderPreview();
    });
  };
  const renderPreview = () => {
    const r = pasted();
    preview.hidden = !r;
    if (!r) { addButton.textContent = '新增個股'; return; }
    const room = MAX_ITEMS - (context.watchlist.groups().find((g) => g.id === groupId)?.items.length ?? 0);
    preview.textContent = pasteSummary(r, codesAsk.pending) + (r.fresh.length > room ? `・一個群組最多 ${MAX_ITEMS} 檔，還能加 ${Math.max(0, room)} 檔` : '');
    addButton.textContent = r.fresh.length ? `新增 ${r.fresh.length} 檔` : '新增個股';
  };
  input.addEventListener('input', () => { note.textContent = ''; askCodes(); renderPreview(); suggest.update(); });
  input.addEventListener('focus', () => suggest.update());
  input.addEventListener('keydown', (e) => {
    if (suggest.key(e)) { e.preventDefault(); return; }
    // 組字中（注音、倉頡）的 Esc 是取消組字；候選開著時第一下 Esc 只收候選，第二下才收整排
    if (e.key !== 'Escape' || composing(e)) return;
    if (suggest.shown()) { e.preventDefault(); suggest.clear(); return; }
    if (quick) { e.preventDefault(); setQuick(false); scroller.focus(); }
  });
  /** 新增個股那一排還看得到（電腦平常跳出來的、或編輯中）：加完游標才放回去（結果照寫，收起來之後再打開時清掉）。 */
  const addRowShown = () => editing || quick;
  /** 從候選清單選了一檔：加進看著的群組，框清空、游標留著，可以接著加下一檔。 */
  async function addPicked(id: InstrumentId): Promise<void> {
    if (rowsAuto || addButton.disabled) return;
    const shown = `${shownSymbol(id, context.data.info(id))} ${shownName(context.data.info(id))}`.trim();
    if (inGroup(id)) { note.textContent = `${shown} 已經在這個群組裡`; return; }
    const target = groupId;
    const typed = input.value;
    addButton.disabled = true;
    const r = await core.add(target, [id]);
    addButton.disabled = false;
    if (disposed) return;
    // 等回來的時候又打了別的字：留著
    if (!r.failed && input.value === typed) { input.value = ''; suggest.clear(); renderPreview(); }
    note.textContent = r.failed ? `沒有加進去：${itemReason(r.failed.reason)}` : r.already.length ? `${shown} 已經在這個群組裡` : `已新增 ${shown}`;
    if (addRowShown()) input.focus();
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    // 自動群組不能加（輸入框也藏起來了）
    if (rowsAuto) return;
    if (!codesAsk.pending) { submit(groupId); return; }
    // 一串代號裡有還在問伺服器的：問完再加，不漏掉；中間改了字就不算
    const [typed, target] = [input.value, groupId];
    addButton.disabled = true;
    void codesAsk.settle().then(() => {
      addButton.disabled = false;
      if (!disposed && input.value === typed) submit(target);
    });
  });
  /** 等的時候換了群組：寫出加到哪一組（加的是按下去時看的那一組）。還沒有群組時主程式會建一個，不算換。 */
  const into = (target: string | undefined) => (target === undefined || target === groupId ? '' : ` 到「${context.watchlist.groups().find((g) => g.id === target)?.name ?? '原本的群組'}」`);
  function submit(target: string | undefined): void {
    const many = pasted(target);
    if (many) {
      // 一串代號：只送認得、還不在群組裡的；不認得的留在輸入框裡
      const typed = input.value;
      if (!many.fresh.length) { note.textContent = many.unknown.length ? codesMissed || '沒有認得的代號' : '都已經在這個群組裡'; return; }
      addButton.disabled = true;
      void (async () => {
        // 按下去時看的那個群組被藏起來（切了群組又刪掉）：不會跑到別的群組（core.add 對不在的群組回 unknownGroup）
        // 一個批次指令（第 5 段）：伺服器每一檔照樣檢查、整批加或整批不加
        const r = await core.add(target, many.fresh);
        addButton.disabled = false;
        if (disposed) return;
        const left = r.failed ? many.fresh.map((id) => shownSymbol(id, context.data.info(id))) : [];
        if (input.value === typed) { input.value = [...left, ...many.unknown].join(' '); renderPreview(); }
        const already = r.already.length ? `（${r.already.length} 檔已經在了）` : '';
        note.textContent = r.failed ? `沒有加進去：${itemReason(r.failed.reason)}` : [`已新增 ${r.added.length} 檔${into(target)}${already}`, codesMissed].filter(Boolean).join('；');
        if (addRowShown()) input.focus();
      })();
      return;
    }
    // 一個代號：直接加
    const codes = splitCodes(input.value);
    if (!codes.length) return;
    const typed = input.value;
    addButton.disabled = true;
    note.textContent = '';
    // 加進按下去時看的那個群組：加到一半切了群組、那個群組被藏起來，剩下的不會跑到別的群組（審查 m6）
    void (async () => {
      const failed: string[] = [];
      let reason: string | undefined;
      for (const code of codes) {
        if (target && !context.watchlist.groups().some((g) => g.id === target)) { failed.push(code); reason ??= '這個群組不在了'; continue; }
        const r = await context.watchlist.add(target, code);
        if (r.ok) continue;
        failed.push(code);
        reason ??= r.reason === 'tooManyItems' ? '這個群組滿了' : r.reason === 'badInstrument' ? '找不到這個代號' : r.reason === 'duplicate' ? '已經在這個群組裡' : (r.reason ?? '沒有加進去');
      }
      addButton.disabled = false;
      if (disposed) return;
      // 等回來的時候又打了別的字：留著
      if (input.value === typed) { input.value = failed.join(' '); renderPreview(); suggest.clear(); }
      if (reason) note.textContent = failed.length > 1 ? `${reason}（${failed.length} 檔沒加進去）` : reason;
      else note.textContent = `已新增 ${codes.length === 1 ? codes[0] : `${codes.length} 檔`}${into(target)}`;
      if (addRowShown()) input.focus();
    })();
  }

  // 拖曳排序：把手（編輯時）馬上開始拖；滑鼠在列上移動超過門檻才開始（沒超過的是點一下切換個股）。
  const drag = rowDrag({
    body,
    scroller,
    // 排序中（不在編輯）畫面上的不是群組存的順序：不能拖
    mode: (e) => (rowsAuto ? false : (e.target as Element).closest('.wl-handle') ? (editing ? 'now' : false) : e.pointerType === 'mouse' && !(sort && !editing) ? 'threshold' : false),
    axis: () => (horizontal() ? 'x' : 'y'),
    onDrop: (order) => commitOrder(order),
    // 手勢結束（有沒有改順序都一樣）：拖的時候錯過的重畫補上
    onEnd: () => { if (renderLater && !disposed) { renderLater = false; renderRows(); } },
  });

  /** 送出去、還沒回來的排序：這時 ↑↓ 先不動（同一個版本號連送兩次，第二次一定被擋，第 2 輪查核 S5）。 */
  let reordering = 0;
  /** 第一檔的往前、最後一檔的往後按了不會動：看起來是灰的（第 2 輪查核 S8）。 */
  function markEnds(): void {
    rows.forEach((r, i) => {
      r.tr.querySelector('.wl-move-up')?.setAttribute('aria-disabled', String(i === 0));
      r.tr.querySelector('.wl-move-down')?.setAttribute('aria-disabled', String(i === rows.length - 1));
    });
  }
  /** 畫面上的列已經照 order 排好：記下來、存到伺服器（被擋就照最新的清單畫回去）。 */
  function commitOrder(order: InstrumentId[]): void {
    const target = rowsGroup;
    if (!target) return;
    const byId = new Map(rows.map((r) => [r.id, r]));
    rows = order.flatMap((id) => (byId.get(id) ? [byId.get(id)!] : []));
    markEnds();
    reordering++;
    root.classList.add('wl-reordering');
    void context.watchlist.reorder(target, groupRevision, order).then((r) => {
      if (--reordering === 0) root.classList.remove('wl-reordering');
      note.textContent = r.ok ? '' : reasonText(r.reason);
      if (!r.ok && rowsGroup === target && !disposed) renderRows();
    });
  }
  /** 編輯時的 ↑↓：那一檔和前一檔（或後一檔）對調；頭尾不動。 */
  function moveBy(id: InstrumentId, delta: -1 | 1, button: HTMLElement): void {
    if (!editing || rowsAuto || drag.active() || reordering) return;
    const order = rows.map((r) => r.id);
    const i = order.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j]!, order[i]!];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const hadFocus = document.activeElement === button;
    body.append(...order.map((x) => byId.get(x)!.tr));
    // 搬動列會讓焦點掉：放回去
    if (hadFocus) button.focus({ preventScroll: true });
    commitOrder(order);
    reportOrder();
  }

  /**
   * 電腦版直式編輯時，群組管理每一組排成一行：左欄放不下就請版面暫時加寬，完成時還原（使用者 2026-12-14）。
   * 橫式的編輯本來就加寬了左邊那一欄（樣式），不用。
   */
  const fitEditing = () => {
    if (phone || !context.place?.widen) return;
    if (!editing || horizontal()) { context.place.widen(); return; }
    const widest = Math.max(0, ...[...tools.manager.querySelectorAll<HTMLElement>('.wl-group')].map((li) => li.scrollWidth - li.clientWidth));
    if (widest > 0) context.place.widen(Math.ceil(root.clientWidth + widest + 2));
  };

  const setEditing = (on: boolean) => {
    setQuick(false);
    if (on === editing) return;
    editing = on;
    root.classList.toggle('editing', editing);
    editButton.textContent = editing ? '完成' : '編輯';
    editButton.setAttribute('aria-pressed', String(editing));
    groupRow?.setEditing(editing);
    if (editing) tools.render();
    fitEditing();
    clearInterval(liveTimer);
    liveTimer = editing ? setInterval(() => tools.refreshLive(), 1000) : undefined;
    // 手機：離開編輯時勾選的都取消（下次進來從沒選開始）
    if (phone && !editing) core.clear();
    // 排序中進出編輯要換順序（編輯時照群組存的順序）
    if (sort) renderRows();
    renderPicks();
    renderSortBar();
  };
  /**
   * 電腦版平常跳出的新增個股那一排：加完不收（框清空、游標留著）；點到這一排以外的地方、滾動滑鼠滾輪、按 Esc 或再點一次按鈕才收，
   * 收起來時沒送出的字清掉（使用者 2026-12-17）。
   */
  const onQuickPointer = (e: PointerEvent) => {
    const t = e.target as Node;
    if (form.contains(t) || quickButton.contains(t)) return;
    setQuick(false);
  };
  const onQuickWheel = (e: WheelEvent) => { if (!suggest.element.contains(e.target as Node)) setQuick(false); };
  const onQuickKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented && !composing(e)) setQuick(false); };
  function setQuick(on: boolean): void {
    if (phone || quick === on || (on && rowsAuto)) return;
    quick = on;
    root.classList.toggle('wl-quick', on);
    quickButton.setAttribute('aria-expanded', String(on));
    if (on) {
      document.addEventListener('pointerdown', onQuickPointer, true);
      document.addEventListener('wheel', onQuickWheel, { capture: true, passive: true });
      document.addEventListener('keydown', onQuickKey);
      // 上一次留下的字與結果（收起來之後才回來的「已新增」、編輯時留在框裡的字）不帶到這一次
      clearAddRow();
      input.focus();
      return;
    }
    document.removeEventListener('pointerdown', onQuickPointer, true);
    document.removeEventListener('wheel', onQuickWheel, true);
    document.removeEventListener('keydown', onQuickKey);
    clearAddRow();
  }
  /** 新增個股那一排收起來：沒送出的字、提示、候選都清掉（下次打開是空的）。 */
  function clearAddRow(): void {
    input.value = '';
    note.textContent = '';
    suggest.clear();
    codesAsk.cancel();
    renderPreview();
  }
  editButton.addEventListener('click', () => setEditing(!editing));
  // 電腦版的「新增個股」：平常跳出新增個股那一排（再點一次收起來）；編輯時那一排本來就在，游標移過去
  quickButton.addEventListener('click', () => {
    if (editing) { input.focus(); return; }
    setQuick(!quick);
  });

  // ---- 手機：排序、走勢簡圖的寬度、往左滑的位置、群組清單 ----
  /** 照排序重排畫面上的列（不重建）；順序沒變就不動。 */
  const reorder = () => {
    if (editing || drag.active()) return;
    const order = sort ? sortIds(rows.map((r) => r.id), sort, (x) => context.data.quote(x), (x) => shownSymbol(x, context.data.info(x))) : (shownGroups(context.watchlist).find((g) => g.id === rowsGroup)?.items ?? []);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const next = order.flatMap((id) => (byId.get(id) ? [byId.get(id)!] : []));
    if (next.length !== rows.length || next.every((r, i) => r === rows[i])) return;
    rows = next;
    body.append(...rows.map((r) => r.tr));
    reportOrder();
  };
  /** 排序中：每隔一段時間照最新的價格重排（手指、滑鼠正按著的時候不動）。 */
  let touching = false;
  const onTouchStart = () => { touching = true; };
  const onTouchEnd = () => { touching = false; };
  const resortTimer = setInterval(() => { if (sort && !touching && !document.hidden) reorder(); }, RESORT_MS);
  scroller.addEventListener('pointerdown', onTouchStart);
  window.addEventListener('pointerup', onTouchEnd, true);
  window.addEventListener('pointercancel', onTouchEnd, true);
  const layoutPhone = () => {
    const w = sparkWidth(scroller.clientWidth);
    root.style.setProperty('--wl-spark-w', `${w}px`);
    if (w !== sparkW) { sparkW = w; for (const r of rows) r.phone?.mini.resize(w); }
    moveThumb();
  };
  /** 表頭下緣那條線上亮的一段：可以往左滑的欄位區（股名那一欄以外）看到的是哪一段。 */
  const moveThumb = () => {
    const total = scroller.scrollWidth - NAME_COL;
    const view = scroller.clientWidth - NAME_COL;
    const room = total - view;
    hbar.hidden = room <= 1 || editing;
    if (hbar.hidden) return;
    const k = view / total;
    thumb.style.width = `${Math.max(16, view * k)}px`;
    thumb.style.transform = `translateX(${(scroller.scrollLeft / room) * (view - Math.max(16, view * k))}px)`;
  };
  const resize = phone && typeof ResizeObserver === 'function' ? new ResizeObserver(layoutPhone) : undefined;
  resize?.observe(scroller);
  // 模組樣式晚一步才載入時表格會變寬：表格本身也看，位置線才會出現
  resize?.observe(table);
  if (phone) scroller.addEventListener('scroll', moveThumb, { passive: true });
  const offAlerts = context.alerts.onChange(() => {
    const before = alerted;
    readAlerts();
    for (const r of rows) if (before.has(r.id) !== alerted.has(r.id)) update(r, false);
  });
  // 連上之後：走勢簡圖拿過的分時中間可能缺一段，看得到的重拿
  const offStale = context.data.onStale((_scope, touches, clear) => {
    const hit = rows.filter((r) => touches(r.id));
    for (const r of hit) if (clear) r.mini.clear(); else r.mini.stale();
    if (seen) for (const r of hit) { seen.unobserve(r.tr); seen.observe(r.tr); }
  });

  // 群組清單（手機的「自選股 ▾」）：從底部浮出，點一個就換過去
  const sheet = document.createElement('dialog');
  sheet.className = 'wl-sheet';
  sheet.setAttribute('aria-label', '換群組');
  const sheetList = document.createElement('div');
  sheetList.className = 'wl-sheet-list';
  sheetList.setAttribute('role', 'listbox');
  sheet.append(sheetList);
  sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
  if (phone) document.body.append(sheet);
  /** 群組清單開著時：每組的摘要那一行，跟著成交更新（關掉就不再看）。 */
  let offSummary: (() => void) | undefined;
  sheet.addEventListener('close', () => { offSummary?.(); offSummary = undefined; });
  /**
   * keep：清單已經開著、照新資料重畫（另一台改了東西）。焦點留在 keep.focus 那一組；那一組不見了或沒給，放回目前的群組。
   * 兩種都不捲動畫面，捲動的位置由呼叫的地方放回去。沒給 keep 是剛打開，焦點放在目前的群組。
   */
  const openGroups = (keep?: { focus: string | undefined }) => {
    const groups = shownGroups(context.watchlist);
    const summaries: { ids: readonly InstrumentId[]; el: HTMLElement }[] = [];
    const paintSummary = (x: { ids: readonly InstrumentId[]; el: HTMLElement }) => {
      const s = groupSummary(x.ids, (id) => context.data.quote(id));
      setText(x.el, summaryText(s));
      setData(x.el, 'dir', summaryDirection(s));
    };
    sheetList.replaceChildren(...groups.map((g) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', String(g.id === groupId));
      b.dataset.group = g.id;
      const name = document.createElement('span');
      name.className = 'wl-sheet-name';
      name.textContent = g.name;
      // 自動群組（第 5 段）：名稱後面一個小字「自動」
      if (isAuto(g)) { const tag = document.createElement('span'); tag.className = 'wl-auto-tag'; tag.textContent = '自動'; name.append(tag); b.classList.add('wl-sheet-auto'); }
      // 群組摘要（第 4 段）：漲、跌、平各幾檔與平均幅度
      const summary = document.createElement('span');
      summary.className = 'wl-sheet-summary num';
      const main = document.createElement('span');
      main.className = 'wl-sheet-main';
      main.append(name, summary);
      // 不給看內容的群組（private，例如庫存）：不寫檔數與漲跌
      if (!g.private) summaries.push({ ids: g.items, el: summary });
      const count = document.createElement('span');
      count.className = 'wl-sheet-count num';
      count.textContent = g.private ? '' : String(g.items.length);
      b.append(main, count);
      b.addEventListener('click', () => {
        sheet.close();
        if (g.id === groupId) return;
        showGroup(g.id);
      });
      return b;
    }));
    for (const x of summaries) paintSummary(x);
    offSummary?.();
    const byId = new Map<InstrumentId, typeof summaries>();
    for (const x of summaries) for (const id of x.ids) { const list = byId.get(id) ?? []; list.push(x); byId.set(id, list); }
    const unwatchSummary = context.data.watch([...byId.keys()], (changed) => {
      const dirty = new Set<(typeof summaries)[number]>();
      for (const id of changed) for (const x of byId.get(id) ?? []) dirty.add(x);
      for (const x of dirty) paintSummary(x);
    });
    offSummary = unwatchSummary;
    if (!sheet.open) sheet.showModal();
    const target = keep?.focus === undefined ? undefined : [...sheetList.querySelectorAll<HTMLElement>('[data-group]')].find((b) => b.dataset.group === keep.focus);
    (target ?? sheetList.querySelector('[aria-selected="true"]') as HTMLElement | null)?.focus({ preventScroll: keep !== undefined });
  };

  // 群組清單開著時另一台增減了股票：清單與摘要照新的成分重畫（獨立查核第 1 輪 5）
  // 焦點與捲動的位置留在使用者正在看的那一組（另一台只改了備註也會叫到這裡；獨立查核第 2 輪 3）
  // 看的這一組沒變（例如另一個自動群組「最近看過」換了內容、別組改了）：列不重畫，正在閃的價格不會被切掉。
  // 自動群組只換了順序（例如「最近看過」把剛看的那一檔排到最前面）也不重畫：畫面上的順序先不動，換檔列的「下一檔」、方向鍵才走得完整份清單，
  // 換組回來或內容增減時才照新的順序（獨立查核第 4 輪）
  const rowsSignature = () => {
    const g = shownGroups(context.watchlist).find((x) => x.id === groupId);
    if (!g) return `none|${groupId ?? ''}`;
    const items = g.auto !== undefined ? [...g.items].sort() : g.items;
    return JSON.stringify([g.id, g.name, g.revision, g.live, g.auto ?? null, items, g.removing ?? [], items.map((id) => context.watchlist.note(id) ?? '')]);
  };
  let shownSignature = '';
  const offWatchlist = context.watchlist.onChange(() => {
    renderTabs();
    const signature = rowsSignature();
    if (signature !== shownSignature || renderLater) renderRows();
    if (!sheet.open) return;
    const focused = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>('[data-group]');
    const focus = focused && sheetList.contains(focused) ? focused.dataset.group : undefined;
    // 會捲動的是清單外面的 dialog（有高度上限）；清單本身也記著，之後樣式改了還是對的（獨立查核第 3 輪 3）
    const top = sheet.scrollTop;
    const listTop = sheetList.scrollTop;
    openGroups({ focus });
    sheet.scrollTop = top;
    sheetList.scrollTop = listTop;
  });
  renderTabs();
  if (phone) layoutPhone();
  applyPrefs(prefs, true);
  renderRows();

  return {
    setInstrument(id) {
      selected = id;
      highlight(true);
    },
    command(name) {
      if (!phone) return false;
      if (name === 'groups') { openGroups(); return true; }
      if (name === 'edit') { setEditing(true); return true; }
      if (name === 'done') { setEditing(false); return true; }
      return false;
    },
    dispose() {
      disposed = true;
      setQuick(false);
      suggest.clear();
      codesAsk.cancel();
      clearInterval(resortTimer);
      clearInterval(liveTimer);
      shown?.disconnect();
      viewer.dispose();
      resize?.disconnect();
      seen?.disconnect();
      offAlerts();
      offStale();
      for (const r of rows) r.mini.dispose();
      offPrefs();
      deskMenu?.dispose();
      scroller.removeEventListener('pointerdown', onTouchStart);
      window.removeEventListener('pointerup', onTouchEnd, true);
      window.removeEventListener('pointercancel', onTouchEnd, true);
      sheet.remove();
      groupRow?.dispose();
      // 拖到一半關掉：放開時不要再重畫（會重新訂報價，之後沒人退；再審）
      renderLater = false;
      unwatch();
      offWatchlist();
      themeWatcher.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      motion?.removeEventListener('change', onMotion);
      clearTimeout(flashTimer);
      drag.dispose();
      tools.dispose();
      core.dispose();
      if (editing) context.place?.widen?.(); // 編輯中被關掉：暫時加寬的左欄還原
      picker.dispose();
      noteEditor.dispose();
      autoBar.dispose();
      own.dispose();
      offSummary?.();
      clearTimeout(messageTimer);
      clearTimeout(preloadTimer);
      cancelPress();
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      window.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('keydown', onKey, true);
      menu.remove();
      root.replaceChildren();
    },
  };
};

export const panels = { watchlist: createWatchlist };
/** ☆ 加入自選股（第 3 段）：個股的標題列放的小元件。 */
export const widgets = { star: createStar, note: createNoteLine, 'note-toggle': createNoteToggle };
