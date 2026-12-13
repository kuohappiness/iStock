// 自選股群組的管理（docs/tasks/first-release-batch1.md 3b）：「編輯」時出現的群組清單（改名、往前往後移、刪除、新增），
// 與刪除的確認、10 秒復原的提示列。伺服器的指令在主程式（WatchlistAccess）；這裡只畫畫面、把使用者看到的那一版 revision 帶回去。
// - 刪除要再確認一次，寫出群組名稱與裡面有幾檔；確認之後群組先藏起來，10 秒內可以復原（主程式等 10 秒才送）。
// - 另一台裝置在這之間改過那個群組（加了一檔），伺服器擋下來：寫出現在有幾檔，請使用者再確認一次。
// - 兩台同時改（改名、排序），後到的被擋：主程式已經拿了最新的清單，這裡寫「已被另一台裝置更新」。
// - 即時設定（自選股第 2 段）：每一組三選一（自動、一直即時、只要快照），旁邊寫這一組現在是不是都即時；
//   一直即時的群組加起來超過名額時，清單上方寫出超過幾檔（live.ts）。
import type { GroupDeletion, GroupLive, PanelContext, WatchlistGroupView, WatchlistResult } from '@istock/sdk';
import { groupLiveStatus, LIVE_LABELS } from './live.ts';

/** 主程式回的「送出去了、沒等到回應」。 */
const NO_REPLY = '伺服器沒有回應';

/** 被拒絕的原因，寫給人看的。 */
export function reasonText(reason: string | undefined): string {
  switch (reason) {
    case 'staleRevision':
    case 'notSameItems':
    case 'unknownGroup': return '已被另一台裝置更新，畫面是最新的了，請再試一次';
    case 'tooManyGroups': return '群組太多了（最多 50 個）';
    case 'badName': return '名稱要 1～50 個字';
    case 'groupExists': return '這個群組已經有了，請再試一次';
    default: return reason ?? '沒有改成';
  }
}

export interface GroupToolsHooks {
  /** 這個面板現在看的群組。 */
  current(): string | undefined;
  /** 切到這個群組（新增之後、復原之後）。 */
  show(groupId: string): void;
  /** 在面板上方寫一句話（空字串是清掉）。 */
  say(text: string): void;
}

export interface GroupTools {
  /** 群組清單（只在編輯時看得到）。 */
  readonly manager: HTMLElement;
  /** 刪除的確認與復原的提示列。 */
  readonly banner: HTMLElement;
  /** 清單變了：重畫群組清單（正在打字的名稱不動）。 */
  render(): void;
  /** 只重寫每一組的即時狀態與超過名額的那一句（編輯時每秒一次）。 */
  refreshLive(): void;
  /** 問要不要刪除這個群組。 */
  askDelete(group: WatchlistGroupView): void;
  /** 面板關掉：等著的刪除現在送。 */
  dispose(): void;
}

interface GroupRow { li: HTMLLIElement; name: HTMLInputElement; count: HTMLSpanElement; live: HTMLSelectElement; status: HTMLSpanElement; up: HTMLButtonElement; down: HTMLButtonElement }

const button = (text: string, label?: string) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  if (label) b.setAttribute('aria-label', label);
  return b;
};

export function createGroupTools(context: PanelContext<HTMLElement>, hooks: GroupToolsHooks): GroupTools {
  const access = context.watchlist;
  const manager = document.createElement('div');
  manager.className = 'wl-groups';
  const list = document.createElement('ul');
  list.className = 'wl-group-list';
  list.setAttribute('aria-label', '群組');
  const createForm = document.createElement('form');
  createForm.className = 'wl-new-group';
  const createInput = document.createElement('input');
  createInput.placeholder = '新群組的名稱';
  createInput.setAttribute('aria-label', '新群組的名稱');
  createInput.maxLength = 50;
  createInput.autocomplete = 'off';
  const createButton = document.createElement('button');
  createButton.type = 'submit';
  createButton.textContent = '新增群組';
  createForm.append(createInput, createButton);
  // 一直即時的群組加起來超過名額時寫在這裡
  const over = document.createElement('p');
  over.className = 'wl-live-over';
  over.setAttribute('role', 'status');
  over.hidden = true;
  manager.append(over, list, createForm);

  const banner = document.createElement('div');
  banner.className = 'wl-banner';
  banner.setAttribute('role', 'status');
  banner.hidden = true;

  const rows = new Map<string, GroupRow>();
  let pending: { deletion: GroupDeletion; group: WatchlistGroupView } | undefined;
  /** 提示列現在是哪一次刪除的（上一次的結果晚到時不蓋掉這一次的）。 */
  let bannerFor: GroupDeletion | undefined;

  const run = async (work: Promise<WatchlistResult>) => {
    const r = await work;
    hooks.say(r.ok ? '' : reasonText(r.reason));
    return r;
  };

  const move = (id: string, step: number) => {
    const ids = access.groups().map((g) => g.id);
    const i = ids.indexOf(id);
    const j = i + step;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    void run(access.reorderGroups(access.groupsRevision(), ids));
  };

  const rowFor = (g: WatchlistGroupView): GroupRow => {
    let row = rows.get(g.id);
    if (row) return row;
    const li = document.createElement('li');
    li.className = 'wl-group';
    li.dataset.group = g.id;
    const name = document.createElement('input');
    name.className = 'wl-group-name';
    name.maxLength = 50;
    name.autocomplete = 'off';
    name.setAttribute('aria-label', '群組名稱');
    // 改名帶的是開始改的時候看到的那一版：改到一半另一台改了這個群組，送出去會被擋、不會蓋掉
    name.addEventListener('focus', () => { name.dataset.revision = String(access.groups().find((x) => x.id === g.id)?.revision ?? ''); });
    name.addEventListener('change', () => {
      const now = access.groups().find((x) => x.id === g.id);
      const value = name.value.trim();
      if (!now || value === now.name) { name.value = now?.name ?? name.value; return; }
      if (!value) { name.value = now.name; hooks.say('名稱不能是空的'); return; }
      const revision = name.dataset.revision ? Number(name.dataset.revision) : now.revision;
      void run(access.renameGroup(g.id, revision, value)).then((r) => { if (!r.ok) name.value = access.groups().find((x) => x.id === g.id)?.name ?? value; });
    });
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); name.blur(); } });
    const count = document.createElement('span');
    count.className = 'wl-group-count';
    // 即時設定（自選股第 2 段）：不在第一眼的畫面上，編輯群組時才看得到
    const live = document.createElement('select');
    live.className = 'wl-group-live';
    live.setAttribute('aria-label', '即時設定');
    for (const value of ['auto', 'always', 'snapshot'] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = LIVE_LABELS[value];
      live.append(option);
    }
    // 選單顯示的值：自己送的還在等結果時是選的那個，其他時候一律是伺服器存的（有焦點也一樣；另一台改的、逾時之後才到的變動都跟上：
    // 第 1～3 輪 R6）。只看最後送的那一筆的結果：連改兩次時，前一筆的失敗或逾時不蓋掉後一筆，也不寫它的提示。
    // 和改名一樣帶「開始選的時候看到的那一版」（拿到焦點、按下去時記）：選單開著時另一台改了，瀏覽器展開的選單還是舊的選項，
    // 按 Tab 會把舊值當成新選的送出去；看到的那一版和伺服器現在的不一樣就不送，改成伺服器的值並寫出來（第 4 輪 R6）。
    // 自己逾時之後才到的變動也一樣要再選一次（分不出是誰改的；寧可多按一次，不寫回舊值）。
    // 看到的那一版是開始選的時候選單上的值：自己送的還在等時是選的那個。等的時候打開了選單，結果回來時不改這一版
    // （展開的選單還是那時的選項；第 5 輪）；沒打開的話結果回來時換成伺服器的（用鍵盤接著選不用先離開）。
    const serverLive = () => access.groups().find((x) => x.id === g.id)?.live ?? 'auto';
    let liveSeq = 0;
    let liveBase: GroupLive | undefined;
    let openedWhilePending = false;
    const begin = () => { liveBase = live.value as GroupLive; openedWhilePending = !!live.dataset.pending; };
    live.addEventListener('focus', begin);
    live.addEventListener('pointerdown', begin);
    live.addEventListener('change', () => {
      const value = live.value as GroupLive;
      const now = serverLive();
      if (!live.dataset.pending && liveBase !== undefined && liveBase !== now) {
        liveBase = now;
        live.value = now;
        hooks.say(`「${access.groups().find((x) => x.id === g.id)?.name ?? g.name}」的即時設定剛變成「${LIVE_LABELS[now]}」；要改請再選一次`);
        return;
      }
      const seq = ++liveSeq;
      live.dataset.pending = '1';
      // 結果回來時伺服器的變動已經推過了：照伺服器的（失敗就回到原本的）
      void access.setLive(g.id, value).then((r) => {
        if (seq !== liveSeq) return;
        hooks.say(r.ok ? '' : reasonText(r.reason));
        delete live.dataset.pending;
        live.value = serverLive();
        if (!openedWhilePending) liveBase = live.value as GroupLive;
        openedWhilePending = false;
      });
    });
    const status = document.createElement('span');
    status.className = 'wl-group-status';
    const up = button('↑', '往前移');
    up.addEventListener('click', () => move(g.id, -1));
    const down = button('↓', '往後移');
    down.addEventListener('click', () => move(g.id, 1));
    const remove = button('刪除', `刪除群組`);
    remove.className = 'wl-group-delete';
    remove.addEventListener('click', () => { const now = access.groups().find((x) => x.id === g.id); if (now) askDelete(now); });
    li.append(name, count, live, status, up, down, remove);
    row = { li, name, count, live, status, up, down };
    rows.set(g.id, row);
    return row;
  };

  const render = () => {
    const groups = access.groups();
    const seen = new Set<string>();
    const ordered = groups.map((g, i) => {
      seen.add(g.id);
      const row = rowFor(g);
      if (document.activeElement !== row.name) row.name.value = g.name;
      row.count.textContent = `${g.items.length} 檔`;
      if (!row.live.dataset.pending) row.live.value = g.live;
      // 有焦點的按鈕要變成不能按時，焦點移到另一個方向的按鈕（不能按的按鈕會掉焦點，鍵盤的人就找不到位置了）
      const upOff = i === 0;
      const downOff = i === groups.length - 1;
      // 先把會變成能按的打開，才移得過去（移到還是不能按的按鈕上不會有作用）
      if (!upOff) row.up.disabled = false;
      if (!downOff) row.down.disabled = false;
      if (upOff && document.activeElement === row.up && !downOff) row.down.focus();
      if (downOff && document.activeElement === row.down && !upOff) row.up.focus();
      row.up.disabled = upOff;
      row.down.disabled = downOff;
      return row.li;
    });
    for (const id of [...rows.keys()]) if (!seen.has(id)) rows.delete(id);
    refreshLive();
    // 照新的順序排：只搬沒有焦點的那幾列。搬到有焦點的那一列會讓它失焦（鍵盤按往前移之後焦點掉到最外面、改名打到一半被送出；審查 m7）。
    for (const child of [...list.children]) if (!ordered.includes(child as HTMLLIElement)) child.remove();
    const focused = ordered.find((li) => li.contains(document.activeElement));
    for (let i = 0; i < ordered.length; i++) {
      for (let guard = 0; list.children[i] !== ordered[i] && guard <= ordered.length; guard++) {
        const here = list.children[i];
        if (ordered[i] !== focused) list.insertBefore(ordered[i]!, here ?? null);
        else if (here) list.append(here); // 有焦點的那一列要往前：把擋在前面的搬到後面
      }
    }
  };

  function refreshLive(): void {
    const groups = access.groups();
    for (const g of groups) {
      const row = rows.get(g.id);
      if (!row) continue;
      const text = groupLiveStatus(g, access.notRealtime(g.id));
      if (row.status.textContent !== text) row.status.textContent = text;
    }
    const { count, over: n } = access.alwaysOver() ?? { count: 0, over: 0 };
    const text = n ? `一直即時的群組共 ${count} 檔，超過即時名額 ${n} 檔：排在後面的只有快照` : '';
    if (over.textContent !== text) over.textContent = text;
    over.hidden = !text;
  }

  createForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = createInput.value.trim();
    if (!value) { hooks.say('名稱不能是空的'); return; }
    createButton.disabled = true;
    void run(access.createGroup(value)).then((r) => {
      createButton.disabled = false;
      if (r.ok && 'groupId' in r && typeof r.groupId === 'string') { createInput.value = ''; hooks.show(r.groupId); }
    });
  });

  // ---- 刪除：確認、10 秒復原 ----

  const showBanner = (text: string, actions: HTMLButtonElement[], tone: 'ask' | 'undo' | 'warn') => {
    const p = document.createElement('span');
    p.className = 'wl-banner-text';
    p.textContent = text;
    banner.replaceChildren(p, ...actions);
    banner.dataset.tone = tone;
    banner.hidden = false;
    bannerFor = undefined;
  };
  const hideBanner = () => { banner.hidden = true; banner.replaceChildren(); bannerFor = undefined; };

  function askDelete(group: WatchlistGroupView, again = false): void {
    const count = group.items.length;
    const what = count ? `裡面的 ${count} 檔會一起刪掉。` : '這個群組是空的。';
    let text = again ? `「${group.name}」剛被另一台裝置改過，現在有 ${count} 檔。還要刪除嗎？` : `刪除群組「${group.name}」？${what}`;
    // 上一個還在等 10 秒：按下這一次的「刪除」時才送出去（一次清好幾個群組時不必每個等 10 秒；審查 m8）。按取消的話上一個照樣可以復原（再審）。
    const before = pending && pending.group.id !== group.id ? pending : undefined;
    if (before) text += `（「${before.group.name}」就不能復原了）`;
    const yes = button('刪除');
    yes.className = 'wl-confirm-delete';
    const no = button('取消');
    yes.addEventListener('click', () => { if (before && pending === before) before.deletion.sendNow(); confirmDelete(group); });
    no.addEventListener('click', () => { if (pending) showUndo(pending.deletion, pending.group); else hideBanner(); });
    showBanner(text, [yes, no], 'ask');
    yes.focus({ preventScroll: true });
  }

  const showUndo = (deletion: GroupDeletion, group: WatchlistGroupView) => {
    const undo = button('復原');
    undo.className = 'wl-undo';
    undo.addEventListener('click', () => {
      if (deletion.undo()) { hideBanner(); hooks.show(group.id); } else hooks.say('已經送出去了，復原不了');
    });
    showBanner(`已刪除「${group.name}」`, [undo], 'undo');
    bannerFor = deletion;
  };

  const confirmDelete = (group: WatchlistGroupView) => {
    const deletion = access.deleteGroup(group.id, group.revision);
    pending = { deletion, group };
    showUndo(deletion, group);
    void deletion.outcome.then((outcome) => {
      if (pending?.deletion === deletion) pending = undefined;
      if (!outcome.sent) return; // 復原了
      const mine = bannerFor === deletion;
      if (outcome.ok) { if (mine) hideBanner(); return; }
      // 送出去了、沒等到回應，重拿清單也拿不到：不知道刪了沒（再審）
      const unsure = outcome.reason === NO_REPLY;
      const message = unsure
        ? `不確定有沒有刪掉「${group.name}」：伺服器沒有回應。連上之後以清單為準`
        : outcome.reason === 'staleRevision'
          ? `「${group.name}」剛被另一台裝置改過，沒有刪掉；要刪的話請再按一次刪除`
          : `沒有刪掉「${group.name}」：${reasonText(outcome.reason)}`;
      if (!mine) {
        // 提示列在問別的群組：這一次的結果寫在面板上方。被擋的群組照樣回到清單上，看得到現在的檔數
        hooks.say(message);
        return;
      }
      if (outcome.reason === 'staleRevision') {
        // 主程式已經拿了最新的清單：照現在的檔數再問一次
        const now = access.groups().find((g) => g.id === group.id);
        if (now) { askDelete(now, true); return; }
      }
      const ok = button('知道了');
      ok.addEventListener('click', hideBanner);
      showBanner(message, [ok], 'warn');
    });
  };

  return {
    manager,
    banner,
    render,
    refreshLive,
    askDelete: (group) => askDelete(group),
    dispose: () => { pending?.deletion.sendNow(); },
  };
}
