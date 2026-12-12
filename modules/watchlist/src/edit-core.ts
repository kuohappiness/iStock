// 自選股編輯的核心（docs/tasks/watchlist-editing.md 第 1 段、3.1「一套核心、兩層操作」）：選了哪幾檔、移除與 10 秒復原、
// 移到／複製到別的群組、加入貼上的代號、把排序存成群組的順序。手機（勾選圈、底部動作列）與電腦（Ctrl／Shift 點選、Delete、右鍵選單）
// 的操作層都只叫這裡，規則只寫一次，兩邊的行為一定一樣（WL-1-5 用同一份核心的測試跑兩種操作）。
// 伺服器的指令在主程式（WatchlistAccess）；移除的 10 秒復原也在主程式（apps/web/src/data/pending-delete.ts，和刪除群組同一套）。
// 這個檔在 Node 也要載得了：不碰 DOM。
import type { InstrumentId, PendingRemoval, WatchlistAccess, WatchlistResult } from '@istock/sdk';

/** 一個群組最多幾檔（伺服器的 LIMITS.itemsPerGroup；伺服器照樣會擋，這裡先算好才寫得出還能加幾檔）。 */
export const MAX_ITEMS = 500;

/** 點一列怎麼選：only 只選這一檔、toggle 加減這一檔、range 從上一次點的那一檔選到這一檔（換掉原本選的）、rangeAdd 同 range 但加上去。 */
export type PickHow = 'only' | 'toggle' | 'range' | 'rangeAdd';

export class Selection {
  #ids = new Set<InstrumentId>();
  /** Shift 選一段從哪一檔開始：上一次單點或 Ctrl 點的那一檔。 */
  #anchor: InstrumentId | undefined;

  get size(): number { return this.#ids.size; }
  has(id: InstrumentId): boolean { return this.#ids.has(id); }
  /** 選了的，照畫面上的順序。 */
  inOrder(order: readonly InstrumentId[]): InstrumentId[] { return order.filter((id) => this.#ids.has(id)); }

  pick(order: readonly InstrumentId[], id: InstrumentId, how: PickHow): void {
    if (how === 'only') { this.#ids = new Set([id]); this.#anchor = id; return; }
    if (how === 'toggle') {
      if (this.#ids.has(id)) this.#ids.delete(id); else this.#ids.add(id);
      this.#anchor = id;
      return;
    }
    const from = this.#anchor === undefined ? -1 : order.indexOf(this.#anchor);
    const to = order.indexOf(id);
    if (from < 0 || to < 0) { this.pick(order, id, how === 'range' ? 'only' : 'toggle'); return; }
    const span = order.slice(Math.min(from, to), Math.max(from, to) + 1);
    this.#ids = how === 'range' ? new Set(span) : new Set([...this.#ids, ...span]);
  }

  all(order: readonly InstrumentId[]): void { this.#ids = new Set(order); this.#anchor = order[0]; }
  clear(): void { this.#ids.clear(); this.#anchor = undefined; }

  /** 清單變了（移除、另一台改過）：不在畫面上的拿掉。回傳有沒有變。 */
  keep(order: readonly InstrumentId[]): boolean {
    const here = new Set(order);
    const before = this.#ids.size;
    for (const id of [...this.#ids]) if (!here.has(id)) this.#ids.delete(id);
    if (this.#anchor !== undefined && !here.has(this.#anchor)) this.#anchor = undefined;
    return this.#ids.size !== before;
  }
}

/** 電腦的點選：Ctrl（Mac 是 ⌘）加減一檔、Shift 選一段、Ctrl＋Shift 把一段加上去，其他是只選這一檔。 */
export function pickHow(e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): PickHow {
  const add = e.ctrlKey || e.metaKey;
  if (e.shiftKey) return add ? 'rangeAdd' : 'range';
  return add ? 'toggle' : 'only';
}

/** 電腦的鍵盤：Delete（Mac 的 delete 鍵送的是 Backspace）移除選了的那幾檔。 */
export function isRemoveKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean {
  return (e.key === 'Delete' || e.key === 'Backspace') && !e.ctrlKey && !e.altKey && !(e.metaKey && e.key === 'Delete');
}

/** 被拒絕的原因（股票的那幾種），寫給人看的。 */
export function itemReason(reason: string | undefined): string {
  switch (reason) {
    case 'tooManyItems': return `這個群組滿了（最多 ${MAX_ITEMS} 檔）`;
    case 'badInstrument': return '找不到這個代號';
    case 'duplicate': return '已經在這個群組裡';
    case 'targetDeleted': return '目標群組刪掉了';
    case 'notInTarget': return '目標群組裡已經沒有這幾檔（另一台裝置拿掉了，或群組正要刪除）';
    case 'staleRevision':
    case 'notSameItems':
    case 'unknownGroup': return '已被另一台裝置更新，畫面是最新的了，請再試一次';
    default: return reason ?? '沒有改成';
  }
}

/** 畫面上一個可以復原的動作（「已移除 2 檔・復原」）。undo 回傳有沒有復原。 */
export interface UndoOffer { text: string; undo(): Promise<boolean> }

export interface EditHooks {
  /** 畫面上這些列是哪個群組。 */
  group(): string | undefined;
  /** 畫面上的順序。 */
  order(): readonly InstrumentId[];
  /** 選了哪幾檔變了（重畫勾選）。 */
  selectionChanged(): void;
  /** 可以復原的動作；undefined 是拿掉提示。 */
  offer(offer: UndoOffer | undefined): void;
  /** 寫一句話（結果或原因；空字串是清掉）。 */
  say(text: string): void;
  /** 正在送（移到、複製到、加入）：這段時間動作的按鈕不能按。 */
  busy?(on: boolean): void;
}

export type TransferMode = 'move' | 'copy';

export interface AddResult { added: InstrumentId[]; already: InstrumentId[]; failed?: { id: InstrumentId; reason: string } }

export class EditCore {
  readonly selection = new Selection();
  readonly #access: WatchlistAccess;
  readonly #hooks: EditHooks;
  /** 畫面上的那一個可以復原的移除或移到（新的開始時，上一個馬上送）。 */
  #pending: PendingRemoval | undefined;
  /** 等著的那一個是移到哪個群組（移除的是 undefined）。 */
  #pendingMoveTo: string | undefined;
  #busy = false;

  constructor(access: WatchlistAccess, hooks: EditHooks) {
    this.#access = access;
    this.#hooks = hooks;
  }

  get busy(): boolean { return this.#busy; }

  /** 選了的，照畫面上的順序。 */
  selected(): InstrumentId[] { return this.selection.inOrder(this.#hooks.order()); }

  pick(id: InstrumentId, how: PickHow): void {
    this.selection.pick(this.#hooks.order(), id, how);
    this.#hooks.selectionChanged();
  }
  selectAll(): void { this.selection.all(this.#hooks.order()); this.#hooks.selectionChanged(); }
  clear(): void { if (this.selection.size) { this.selection.clear(); this.#hooks.selectionChanged(); } }
  /** 清單重畫之後：不在畫面上的拿掉。 */
  sync(): void { if (this.selection.keep(this.#hooks.order())) this.#hooks.selectionChanged(); }

  /** 移除選了的（或給的）那幾檔：先藏起來，10 秒內可以復原（主程式等 10 秒才送）。 */
  remove(ids: readonly InstrumentId[] = this.selected()): PendingRemoval | undefined {
    const group = this.#hooks.group();
    if (!group || !ids.length || this.#busy) return undefined;
    return this.#scheduleRemoval(group, ids, `已移除 ${ids.length} 檔`);
  }

  /**
   * 移到、複製到另一個群組（第 1 段第 4 點）。超過 500 檔時一檔都不加，寫出原因。
   * 複製：現在就一檔一檔加進目標群組（已經在的不重複加），被擋就停。
   * 移到：和移除一樣先藏起來、10 秒內可以復原；時間到（或切到背景、離開、換群組）主程式才先加進目標群組，
   * 都加好了才從原群組移除，被擋的話原群組一檔都不移除（removeItems 的 moveTo）。
   * 復原時什麼都還沒送，不用回頭拿掉目標群組的：沒有「復原到一半另一台又改了」的情況（獨立查核第 1～3 輪 R2、第 2 輪 1、第 3 輪 1、2）。
   */
  async transfer(mode: TransferMode, to: string, ids: readonly InstrumentId[] = this.selected()): Promise<WatchlistResult> {
    const from = this.#hooks.group();
    const target = this.#access.groups().find((g) => g.id === to);
    if (!ids.length || this.#busy || (mode === 'move' && (!from || from === to))) return { ok: false, reason: 'nothing' };
    if (!target) { this.#hooks.say(itemReason('unknownGroup')); return { ok: false, reason: 'unknownGroup' }; }
    const fresh = ids.filter((id) => !target.items.includes(id));
    // 伺服器算的檔數含等著移除、還藏著的（獨立查核第 1 輪 R6）；藏著的那一檔又加回來不用多一個位置（加回來只是不移除；第 2 輪 4）
    const removing = target.removing ?? [];
    const stored = target.items.length + removing.length;
    if (stored + fresh.filter((id) => !removing.includes(id)).length > MAX_ITEMS) {
      const room = Math.max(0, MAX_ITEMS - stored);
      this.#hooks.say(`「${target.name}」放不下：一個群組最多 ${MAX_ITEMS} 檔，還能加 ${room} 檔`);
      return { ok: false, reason: 'tooManyItems' };
    }
    if (mode === 'move') {
      const already = ids.length - fresh.length;
      this.#scheduleRemoval(from!, ids, `已移 ${ids.length} 檔到「${target.name}」${already > 0 ? `（${already} 檔已經在了）` : ''}`, { to, name: target.name });
      return { ok: true };
    }
    const r = await this.add(to, fresh);
    const already = ids.length - fresh.length + r.already.length;
    if (r.failed) {
      const done = r.added.length ? `，${r.added.length} 檔已經加進「${target.name}」` : '';
      this.#hooks.say(`沒有複製完：${itemReason(r.failed.reason)}${done}`);
      return { ok: false, reason: r.failed.reason };
    }
    this.selection.clear();
    this.#hooks.selectionChanged();
    this.#hooks.say(`已複製 ${ids.length} 檔到「${target.name}」${already > 0 ? `（${already} 檔已經在了）` : ''}`);
    return { ok: true };
  }

  /** 換到別的群組時：等著的移到現在送（不然打開目標群組，剛移過去的 10 秒內看不到）。等著的移除照樣等。 */
  groupChanged(): void { if (this.#pendingMoveTo !== undefined) this.#pending?.sendNow(); }

  /** 一檔一檔加進群組（照順序；已經在的跳過）。被擋就停在那一檔，回傳加了哪幾檔與原因。groupId 是 undefined：還沒有群組，主程式先建一個。 */
  async add(groupId: string | undefined, ids: readonly InstrumentId[], onProgress?: (done: number, total: number) => void): Promise<AddResult> {
    const out: AddResult = { added: [], already: [] };
    if (!ids.length) return out;
    this.#setBusy(true);
    try {
      for (const id of ids) {
        // 加到一半那個群組被刪掉（或等著刪除、藏起來了）：剩下的不加，不會跑到別的群組（審查 m6 的同一件事）
        if (groupId !== undefined && !this.#access.groups().some((g) => g.id === groupId)) { out.failed = { id, reason: 'unknownGroup' }; break; }
        const r = await this.#access.add(groupId, id);
        onProgress?.(out.added.length + out.already.length + 1, ids.length);
        if (r.ok) out.added.push(id);
        else if (r.reason === 'duplicate') out.already.push(id);
        else { out.failed = { id, reason: r.reason ?? '沒有加進去' }; break; }
      }
    } finally {
      this.#setBusy(false);
    }
    return out;
  }

  /**
   * 把畫面上的順序（例如照幅度排好的）存成群組的順序（第 1 段第 6 點）：帶畫面看到的那一版（revision），另一台先改過就被擋。
   * 不讀最新的那一版：畫面還沒重畫（例如拖曳中延後）時，會拿舊的順序蓋掉另一台的新順序（獨立查核第 1 輪建議 1）。
   */
  async saveOrder(ids: readonly InstrumentId[], revision: number): Promise<WatchlistResult> {
    const group = this.#hooks.group();
    if (!group) return { ok: false, reason: 'unknownGroup' };
    const r = await this.#access.reorder(group, revision, ids);
    this.#hooks.say(r.ok ? '已存成這個順序' : itemReason(r.reason));
    return r;
  }

  /** 面板關掉：等著的移除、移到現在送。 */
  dispose(): void { this.#pending?.sendNow(); }

  /** 加入可能疊在一起（貼上的加入還沒做完又按了別的）：算有幾件在做，全部做完才不忙。 */
  #busyCount = 0;
  #setBusy(on: boolean): void {
    this.#busyCount += on ? 1 : -1;
    this.#busy = this.#busyCount > 0;
    this.#hooks.busy?.(this.#busy);
  }

  #scheduleRemoval(group: string, ids: readonly InstrumentId[], text: string, move?: { to: string; name: string }): PendingRemoval {
    // 上一個還在等 10 秒：現在送出去（畫面上一次只有一個「復原」，不會按到別的那一次）
    this.#pending?.sendNow();
    const removal = move ? this.#access.removeItems(group, ids, { moveTo: move.to }) : this.#access.removeItems(group, ids);
    this.#pending = removal;
    this.#pendingMoveTo = move?.to;
    this.selection.clear();
    this.#hooks.selectionChanged();
    this.#hooks.offer({
      text,
      undo: async () => {
        if (!removal.undo()) { this.#hooks.say('已經送出去了，復原不了'); return false; }
        if (this.#pending === removal) { this.#pending = undefined; this.#pendingMoveTo = undefined; this.#hooks.offer(undefined); }
        return true;
      },
    });
    void removal.outcome.then((outcome) => {
      if (this.#pending === removal) { this.#pending = undefined; this.#pendingMoveTo = undefined; this.#hooks.offer(undefined); }
      if (!outcome.sent || outcome.ok) return;
      const groups = this.#access.groups();
      const now = groups.find((g) => g.id === group);
      const left = now ? ids.filter((id) => now.items.includes(id)).length : 0;
      if (!move) { this.#hooks.say(`${left ? `有 ${left} 檔` : ''}沒有移除：${itemReason(outcome.reason)}`); return; }
      // 移除那一步沒做完（有的移了、有的留下，例如已經不在目標群組）：寫出留下幾檔
      if (outcome.reason === 'notInTarget' || (left > 0 && left < ids.length)) { this.#hooks.say(`有 ${left} 檔沒有移到「${move.name}」，留在原群組：${itemReason(outcome.reason)}`); return; }
      // 加入被擋：原群組一檔都沒移除；寫出目標群組現在有其中幾檔（照送出後的清單算，第 4 輪 3）
      const target = groups.find((g) => g.id === move.to);
      const inTarget = target ? ids.filter((id) => target.items.includes(id)).length : 0;
      this.#hooks.say(`沒有移完：${itemReason(outcome.reason)}，原群組沒有移除${inTarget ? `（「${move.name}」裡有其中 ${inTarget} 檔）` : ''}`);
    });
    return removal;
  }
}
