// 自選股編輯的核心（docs/tasks/watchlist-editing.md 第 1 段）：選取、手機與電腦兩種操作、移除與復原、移到／複製到、貼代號、排序存檔。
// 主程式換成記憶體裡的假的（照伺服器的規則：一組最多 500 檔、reorder 帶 revision、重複加當成做過了）；預期值都是寫死的。
// 測試用的代號是虛構的 91xx。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentId, PendingRemoval, WatchlistAccess, WatchlistGroupView, WatchlistResult } from '@istock/sdk';
import { EditCore, isRemoveKey, MAX_ITEMS, pickHow, Selection } from '../src/edit-core.ts';
import type { UndoOffer } from '../src/edit-core.ts';
import { parseCodes, pasteSummary, splitCodes } from '../src/paste.ts';

const T = (code: string): InstrumentId => `TW:${code}`;
const ORDER = ['9101', '9102', '9103', '9104', '9105', '9106'].map(T);

test('選取：單點只選一檔、Ctrl 加減、Shift 從上一次點的選到這一檔、Ctrl＋Shift 加上一段', () => {
  const s = new Selection();
  s.pick(ORDER, T('9102'), 'only');
  s.pick(ORDER, T('9104'), 'range');
  assert.deepEqual(s.inOrder(ORDER), [T('9102'), T('9103'), T('9104')]);
  s.pick(ORDER, T('9103'), 'toggle');
  assert.deepEqual(s.inOrder(ORDER), [T('9102'), T('9104')]);
  // 錨點換成 9103（最後 Ctrl 點的那一檔）：Shift 點 9101 換成 9101～9103
  s.pick(ORDER, T('9101'), 'range');
  assert.deepEqual(s.inOrder(ORDER), [T('9101'), T('9102'), T('9103')]);
  s.pick(ORDER, T('9106'), 'toggle');
  s.pick(ORDER, T('9105'), 'rangeAdd');
  assert.deepEqual(s.inOrder(ORDER), [T('9101'), T('9102'), T('9103'), T('9105'), T('9106')]);
  // 清單變了：不在的拿掉；錨點不在了，Shift 點當成單點
  assert.equal(s.keep([T('9101'), T('9105')]), true);
  assert.deepEqual(s.inOrder(ORDER), [T('9101'), T('9105')]);
  assert.equal(s.keep([T('9101'), T('9105')]), false);
  s.pick(ORDER, T('9103'), 'range');
  assert.deepEqual(s.inOrder(ORDER), [T('9103')]);
  s.all(ORDER);
  assert.equal(s.size, 6);
  s.clear();
  assert.equal(s.size, 0);
});

test('電腦的按鍵：Ctrl 或 ⌘ 是加減、Shift 是一段、兩個都按是加上一段；Delete 與 Mac 的 delete（Backspace）是移除', () => {
  const k = (o: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }>) => ({ ctrlKey: false, metaKey: false, shiftKey: false, ...o });
  assert.equal(pickHow(k({})), 'only');
  assert.equal(pickHow(k({ ctrlKey: true })), 'toggle');
  assert.equal(pickHow(k({ metaKey: true })), 'toggle');
  assert.equal(pickHow(k({ shiftKey: true })), 'range');
  assert.equal(pickHow(k({ shiftKey: true, ctrlKey: true })), 'rangeAdd');
  const key = (key: string, o: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, ...o });
  assert.equal(isRemoveKey(key('Delete')), true);
  assert.equal(isRemoveKey(key('Backspace')), true);
  assert.equal(isRemoveKey(key('Delete', { ctrlKey: true })), false);
  assert.equal(isRemoveKey(key('Backspace', { altKey: true })), false);
  assert.equal(isRemoveKey(key('ArrowDown')), false);
});

const resolve = (known: string[]) => (code: string) => (known.includes(code.trim()) ? T(code.trim()) : undefined);

test('WL-1-4 貼上「9101, 9102\\n9999 9101」：認得 2 檔、不認得 9999、重複的 9101 只算一次', () => {
  const r = parseCodes('9101, 9102\n9999 9101', resolve(['9101', '9102', '9103']), new Set());
  assert.deepEqual(r, { fresh: [T('9101'), T('9102')], already: [], unknown: ['9999'] });
  assert.equal(pasteSummary(r), '認得 2 檔・不認得 9999');
});

test('貼代號：Excel 的一整欄（換行、Tab）、全形逗號、頓號、分號都分得開；已經在群組裡的另外算', () => {
  assert.deepEqual(splitCodes('9101\r\n9102\t9103，9104、9105；9106;'), ['9101', '9102', '9103', '9104', '9105', '9106']);
  const r = parseCodes('9101\r\n9102\r\n9103\r\nABCD\r\nabcd\r\n', resolve(['9101', '9102', '9103']), new Set([T('9102')]));
  assert.deepEqual(r, { fresh: [T('9101'), T('9103')], already: [T('9102')], unknown: ['ABCD'] });
  assert.equal(pasteSummary(r), '認得 2 檔・不認得 ABCD・已經在群組裡 1 檔');
  assert.deepEqual(parseCodes('  \n ', resolve([]), new Set()), { fresh: [], already: [], unknown: [] });
});

// ---- 假的主程式 ----

interface Group { id: string; name: string; revision: number; items: InstrumentId[] }
interface FakeRemoval extends PendingRemoval { groupId: string; instruments: InstrumentId[]; state: 'waiting' | 'undone' | 'sent' }

function fakeAccess(groups: Group[], options: { rejectAdd?: (groupId: string, id: InstrumentId) => string | undefined; removeFails?: string; removeOneFails?: string; removeGate?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  const removals: FakeRemoval[] = [];
  const find = (id: string | undefined) => groups.find((g) => g.id === id);
  const access = {
    // 和主程式一樣：等著移除的藏起來，列在 removing（伺服器上還在）
    groups: (): WatchlistGroupView[] => groups.map((g) => {
      const waiting = (id: InstrumentId) => removals.some((r) => r.state === 'waiting' && r.groupId === g.id && r.instruments.includes(id));
      return { ...g, items: g.items.filter((id) => !waiting(id)), removing: g.items.filter(waiting) };
    }),
    async add(groupId: string | undefined, id: string): Promise<WatchlistResult> {
      const g = find(groupId);
      calls.push(`add ${groupId} ${id}`);
      if (!g) return { ok: false, reason: 'unknownGroup' };
      // 和主程式一樣：等著移除的那一檔又加回來，就從那一批拿掉（不用多一個位置）
      const pending = removals.find((r) => r.state === 'waiting' && r.groupId === g.id && r.instruments.includes(id));
      if (pending) { pending.instruments = pending.instruments.filter((x) => x !== id); return { ok: true }; }
      if (g.items.includes(id)) return { ok: false, reason: 'duplicate' };
      const reject = options.rejectAdd?.(g.id, id) ?? (g.items.length >= MAX_ITEMS ? 'tooManyItems' : undefined);
      if (reject) return { ok: false, reason: reject };
      g.items.push(id);
      g.revision++;
      return { ok: true };
    },
    async remove(groupId: string, id: InstrumentId): Promise<WatchlistResult> {
      const g = find(groupId)!;
      calls.push(`remove ${groupId} ${id}`);
      await options.removeGate?.();
      if (options.removeOneFails) return { ok: false, reason: options.removeOneFails };
      g.items = g.items.filter((x) => x !== id);
      g.revision++;
      return { ok: true };
    },
    removeItems(groupId: string, instruments: readonly InstrumentId[], opts: { onlyIfIn?: string } = {}): PendingRemoval {
      calls.push(`removeItems ${groupId} ${instruments.join(',')}${opts.onlyIfIn ? ` onlyIfIn ${opts.onlyIfIn}` : ''}`);
      let resolve!: (o: WatchlistResult & { sent: boolean }) => void;
      const r: FakeRemoval = {
        groupId, instruments: [...instruments], state: 'waiting',
        outcome: new Promise((res) => { resolve = res; }),
        undo: () => { if (r.state !== 'waiting') return false; r.state = 'undone'; resolve({ ok: false, reason: 'undone', sent: false }); return true; },
        sendNow: () => {
          if (r.state !== 'waiting') return;
          r.state = 'sent';
          if (options.removeFails) { resolve({ ok: false, reason: options.removeFails, sent: true }); return; }
          const g = find(groupId)!;
          // onlyIfIn：送的那一刻已經不在目標群組的，不從原群組移除
          const target = opts.onlyIfIn === undefined ? undefined : find(opts.onlyIfIn);
          const go = r.instruments.filter((x) => !target || target.items.includes(x));
          g.items = g.items.filter((x) => !go.includes(x));
          g.revision++;
          resolve(go.length < r.instruments.length ? { ok: false, reason: 'notInTarget', sent: true } : { ok: true, sent: true });
        },
      };
      removals.push(r);
      return r;
    },
    async reorder(groupId: string, revision: number, ids: readonly InstrumentId[]): Promise<WatchlistResult> {
      const g = find(groupId)!;
      calls.push(`reorder ${groupId} ${revision} ${ids.join(',')}`);
      if (revision !== g.revision) return { ok: false, reason: 'staleRevision' };
      g.items = [...ids];
      g.revision++;
      return { ok: true };
    },
    resolve: resolve(['9101', '9102', '9103', '9104', '9105', '9106', '9107']),
  };
  return { access: access as unknown as WatchlistAccess, calls, removals, groups };
}

function setup(groups: Group[], options: Parameters<typeof fakeAccess>[1] = {}) {
  const fake = fakeAccess(groups, options);
  const said: string[] = [];
  let offer: UndoOffer | undefined;
  const core = new EditCore(fake.access, {
    group: () => 'g1',
    order: () => fake.access.groups().find((g) => g.id === 'g1')!.items,
    selectionChanged: () => {},
    offer: (o) => { offer = o; },
    say: (t) => { said.push(t); },
  });
  return { ...fake, core, said, offer: () => offer };
}
const two = (): Group[] => [
  { id: 'g1', name: '觀察', revision: 1, items: ORDER.slice(0, 5) },
  { id: 'g2', name: '持有', revision: 1, items: [T('9105')] },
];

test('WL-1-5 同一份核心跑兩種操作：手機勾三個圈、電腦單點＋Shift 點，選到的、移除送的、移到送的都一樣', async () => {
  const runs: string[][] = [];
  for (const how of ['phone', 'desktop'] as const) {
    const t = setup(two());
    if (how === 'phone') {
      for (const id of [T('9102'), T('9103'), T('9104')]) t.core.pick(id, 'toggle');
    } else {
      t.core.pick(T('9102'), pickHow({ ctrlKey: false, metaKey: false, shiftKey: false }));
      t.core.pick(T('9104'), pickHow({ ctrlKey: false, metaKey: false, shiftKey: true }));
    }
    assert.deepEqual(t.core.selected(), [T('9102'), T('9103'), T('9104')], how);
    // 手機：底部動作列的「移除」；電腦：Delete 鍵（兩邊都叫 core.remove()）
    if (how === 'desktop') assert.equal(isRemoveKey({ key: 'Delete', ctrlKey: false, metaKey: false, altKey: false }), true);
    t.core.remove();
    assert.equal(t.core.selection.size, 0, '移除之後沒有選的');
    assert.equal(t.offer()?.text, '已移除 3 檔');
    // 手機再勾兩個、電腦 Ctrl 點兩下，移到「持有」（手機的「移到…」、電腦右鍵選單的「移到…」都叫 core.transfer）
    for (const id of [T('9101'), T('9105')]) t.core.pick(id, how === 'phone' ? 'toggle' : pickHow({ ctrlKey: true, metaKey: false, shiftKey: false }));
    assert.deepEqual((await t.core.transfer('move', 'g2')).ok, true);
    runs.push(t.calls);
  }
  assert.deepEqual(runs[0], ['removeItems g1 TW:9102,TW:9103,TW:9104', 'add g2 TW:9101', 'removeItems g1 TW:9101,TW:9105 onlyIfIn g2']);
  assert.deepEqual(runs[1], runs[0]);
});

test('WL-1-2（核心那一半）移除 2 檔、按復原：沒送出移除，順序不變；新的移除開始時上一個馬上送', async () => {
  const t = setup(two());
  t.core.pick(T('9102'), 'toggle');
  t.core.pick(T('9104'), 'toggle');
  t.core.remove();
  assert.deepEqual(t.access.groups()[0]!.items, [T('9101'), T('9103'), T('9105')], '藏起來了');
  assert.equal(await t.offer()!.undo(), true);
  assert.equal(t.offer(), undefined, '復原之後提示拿掉');
  assert.deepEqual(t.groups[0]!.items, ORDER.slice(0, 5), '伺服器的順序不變');
  t.core.remove([T('9101')]);
  t.core.remove([T('9103')]);
  assert.deepEqual(t.removals.map((r) => r.state), ['undone', 'sent', 'waiting']);
  assert.equal(t.offer()?.text, '已移除 1 檔');
  t.core.dispose();
  assert.deepEqual(t.removals.map((r) => r.state), ['undone', 'sent', 'sent'], '面板關掉時現在送');
});

test('WL-1-3 移到：目標群組加入被擋（第二檔被擋）時，原群組一檔都沒被移除；寫出原因與已經加進去的', async () => {
  const t = setup(two(), { rejectAdd: (_g, id) => (id === T('9102') ? 'tooManyItems' : undefined) });
  for (const id of [T('9101'), T('9102'), T('9103')]) t.core.pick(id, 'toggle');
  const r = await t.core.transfer('move', 'g2');
  assert.deepEqual(r, { ok: false, reason: 'tooManyItems' });
  assert.deepEqual(t.calls, ['add g2 TW:9101', 'add g2 TW:9102'], '被擋就停，也沒有 removeItems');
  assert.deepEqual(t.groups[0]!.items, ORDER.slice(0, 5));
  assert.deepEqual(t.said.at(-1), '沒有移完：這個群組滿了（最多 500 檔），1 檔已經加進「持有」，原群組沒有移除');
  assert.equal(t.core.selection.size, 3, '沒成功的話選的還在，可以再試');
});

test('移到、複製到：超過 500 檔時一檔都不加，寫出還能加幾檔', async () => {
  const groups = two();
  groups[1]!.items = Array.from({ length: MAX_ITEMS - 1 }, (_, i) => T(String(10000 + i)));
  const t = setup(groups);
  t.core.pick(T('9101'), 'toggle');
  t.core.pick(T('9102'), 'toggle');
  assert.deepEqual(await t.core.transfer('copy', 'g2'), { ok: false, reason: 'tooManyItems' });
  assert.deepEqual(t.calls, []);
  assert.equal(t.said.at(-1), '「持有」放不下：一個群組最多 500 檔，還能加 1 檔');
});

test('移到：已經在目標群組的不重複加，原群組照樣移除；復原時只拿掉剛加進去的，本來就在的不動', async () => {
  const t = setup(two());
  for (const id of [T('9104'), T('9105')]) t.core.pick(id, 'toggle');
  assert.equal((await t.core.transfer('move', 'g2')).ok, true);
  assert.equal(t.offer()?.text, '已移 2 檔到「持有」（1 檔已經在了）');
  assert.deepEqual(t.groups[1]!.items, [T('9105'), T('9104')]);
  assert.deepEqual(t.access.groups()[0]!.items, [T('9101'), T('9102'), T('9103')], '原群組的那兩檔藏起來');
  assert.equal(await t.offer()!.undo(), true);
  assert.deepEqual(t.groups[0]!.items, ORDER.slice(0, 5), '原群組都在');
  assert.deepEqual(t.groups[1]!.items, [T('9105')], '目標群組回到原本的樣子');
  assert.deepEqual(t.calls.at(-1), 'remove g2 TW:9104');
});

test('複製到：只加進目標群組，原群組不動、沒有復原的提示', async () => {
  const t = setup(two());
  for (const id of [T('9101'), T('9105')]) t.core.pick(id, 'toggle');
  assert.equal((await t.core.transfer('copy', 'g2')).ok, true);
  assert.deepEqual(t.calls, ['add g2 TW:9101']);
  assert.equal(t.offer(), undefined);
  assert.equal(t.said.at(-1), '已複製 2 檔到「持有」（1 檔已經在了）');
  assert.deepEqual(t.groups[0]!.items, ORDER.slice(0, 5));
});

test('貼上的加入：一檔一檔照順序加，已經在的跳過；加到一半群組不在了就停，不會跑到別的群組', async () => {
  const t = setup(two());
  const r = await t.core.add('g2', [T('9106'), T('9105'), T('9107')]);
  assert.deepEqual(r, { added: [T('9106'), T('9107')], already: [T('9105')] });
  t.groups.splice(1, 1);
  const r2 = await t.core.add('g2', [T('9101')]);
  assert.deepEqual(r2, { added: [], already: [], failed: { id: T('9101'), reason: 'unknownGroup' } });
});

test('WL-1-6（核心那一半）排序存檔帶畫面看到的那一版；另一台先改過就被擋、寫出提示', async () => {
  const t = setup(two());
  const sorted = [T('9105'), T('9103'), T('9101'), T('9104'), T('9102')];
  assert.equal((await t.core.saveOrder(sorted, 1)).ok, true);
  assert.deepEqual(t.calls, ['reorder g1 1 TW:9105,TW:9103,TW:9101,TW:9104,TW:9102']);
  assert.equal(t.said.at(-1), '已存成這個順序');
  assert.deepEqual(t.groups[0]!.items, sorted);
  // 畫面還是舊的那一版（另一台先改過、這台的主程式已經收到新版本，但畫面還沒重畫）：帶畫面那一版存，被擋（獨立查核第 1 輪建議 1）
  const stale = setup(two());
  stale.groups[0]!.revision = 2;
  assert.deepEqual(await stale.core.saveOrder(sorted, 1), { ok: false, reason: 'staleRevision' });
  assert.deepEqual(stale.calls, ['reorder g1 1 TW:9105,TW:9103,TW:9101,TW:9104,TW:9102']);
  assert.equal(stale.said.at(-1), '已被另一台裝置更新，畫面是最新的了，請再試一次');
  assert.deepEqual(stale.groups[0]!.items, ORDER.slice(0, 5));
});

test('移到、複製到：剛好放滿 500 檔照常加', async () => {
  const groups = two();
  groups[1]!.items = Array.from({ length: MAX_ITEMS - 1 }, (_, i) => T(String(10000 + i)));
  const t = setup(groups);
  t.core.pick(T('9101'), 'toggle');
  assert.equal((await t.core.transfer('copy', 'g2')).ok, true);
  assert.equal(t.groups[1]!.items.length, MAX_ITEMS);
});

test('移除送出去了卻沒成（例如沒連上）：提示收起來，寫出幾檔沒有移除與原因', async () => {
  const t = setup(two(), { removeFails: '沒有連上伺服器' });
  t.core.pick(T('9101'), 'toggle');
  t.core.pick(T('9102'), 'toggle');
  const removal = t.core.remove()!;
  removal.sendNow();
  await removal.outcome;
  await new Promise((r) => setImmediate(r));
  assert.equal(t.offer(), undefined);
  assert.equal(t.said.at(-1), '有 2 檔沒有移除：沒有連上伺服器');
});

test('移到之後移除已經送出去了才按復原：復原不了、寫出來，目標群組不動', async () => {
  const t = setup(two());
  t.core.pick(T('9101'), 'toggle');
  await t.core.transfer('move', 'g2');
  const offer = t.offer()!;
  t.removals.at(-1)!.sendNow();
  assert.equal(await offer.undo(), false);
  assert.equal(t.said.at(-1), '已經送出去了，復原不了');
  assert.deepEqual(t.groups[1]!.items, [T('9105'), T('9101')]);
  assert.ok(!t.calls.includes('remove g2 TW:9101'));
});

test('移到：等 10 秒時目標群組那一檔被拿掉（另一台反方向搬、或剛復原），送出時不從原群組移除，寫出來（獨立查核第 1 輪 R1、R2）', async () => {
  const t = setup(two());
  t.core.pick(T('9101'), 'toggle');
  t.core.pick(T('9102'), 'toggle');
  assert.equal((await t.core.transfer('move', 'g2')).ok, true);
  assert.equal(t.calls.at(-1), 'removeItems g1 TW:9101,TW:9102 onlyIfIn g2');
  // 另一台把 9101 從「持有」移走了
  t.groups[1]!.items = t.groups[1]!.items.filter((x) => x !== T('9101'));
  t.removals.at(-1)!.sendNow();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(t.groups[0]!.items, [T('9101'), T('9103'), T('9104'), T('9105')], '9101 留在原群組，9102 照常移走');
  assert.equal(t.said.at(-1), '有 1 檔沒有移除：目標群組裡已經沒有這幾檔（另一台裝置改過，或剛復原），留在原群組');
});

test('移到之後復原，拿掉目標群組那幾檔時失敗：寫出幾檔沒拿掉，不說成都復原了（獨立查核第 1 輪 R2）', async () => {
  const t = setup(two(), { removeOneFails: 'noReply' });
  t.core.pick(T('9101'), 'toggle');
  await t.core.transfer('move', 'g2');
  assert.equal(await t.offer()!.undo(), true);
  assert.deepEqual(t.groups[0]!.items, ORDER.slice(0, 5), '原群組都在');
  assert.match(t.said.at(-1)!, /^原群組都回來了，但「持有」有 1 檔沒拿掉：/);
});

test('移到、複製到的 500 檔預檢算伺服器上的檔數（含等著移除、還藏著的）（獨立查核第 1 輪 R6）', async () => {
  const groups = two();
  groups[1]!.items = Array.from({ length: MAX_ITEMS - 1 }, (_, i) => T(String(10000 + i)));
  const t = setup(groups);
  // 「持有」裡有一檔正在等 10 秒移除：畫面上 498 檔，伺服器上還是 499 檔
  t.access.removeItems('g2', [T('10000')]);
  assert.equal(t.access.groups()[1]!.items.length, MAX_ITEMS - 2);
  t.core.pick(T('9101'), 'toggle');
  t.core.pick(T('9102'), 'toggle');
  assert.deepEqual(await t.core.transfer('copy', 'g2'), { ok: false, reason: 'tooManyItems' });
  assert.equal(t.said.at(-1), '「持有」放不下：一個群組最多 500 檔，還能加 1 檔');
});

test('移到加到一半面板關掉了：加完不從原群組移除（復原的提示已經看不到）（獨立查核第 1 輪建議 2）', async () => {
  const t = setup(two());
  t.core.pick(T('9101'), 'toggle');
  const running = t.core.transfer('move', 'g2');
  t.core.dispose();
  assert.deepEqual(await running, { ok: false, reason: 'disposed' });
  assert.ok(!t.calls.some((c) => c.startsWith('removeItems')), t.calls.join('|'));
  assert.deepEqual(t.groups[0]!.items, ORDER.slice(0, 5));
});

test('移到之後按復原、目標群組還在拿掉的時候又移一次：等復原做完才開始，股票不會兩邊都不見（獨立查核第 2 輪 1）', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const t = setup(two(), { removeGate: () => gate });
  const [X, Y] = [T('9101'), T('9102')];
  t.core.pick(X, 'toggle');
  t.core.pick(Y, 'toggle');
  await t.core.transfer('move', 'g2');
  const undone = t.offer()!.undo(); // 復原：開始拿掉「持有」的 X、Y（卡在 gate）
  await new Promise((r) => setImmediate(r));
  assert.equal(t.core.busy, true, '復原還在做：動作列先停用');
  const again = t.core.transfer('move', 'g2', [Y]); // 又把 Y 移到「持有」
  await new Promise((r) => setImmediate(r));
  t.removals.at(-1)!.sendNow(); // 這時切到背景：等著的都送
  open();
  await undone;
  assert.equal((await again).ok, true);
  t.removals.at(-1)!.sendNow();
  assert.ok(t.groups.some((g) => g.items.includes(Y)), JSON.stringify(t.groups));
  assert.deepEqual(t.groups[1]!.items, [T('9105'), Y], 'Y 在「持有」');
  assert.ok(!t.groups[0]!.items.includes(Y), 'Y 移走了');
});

test('移到之後另一台把原群組那一檔移除了，這台才按復原：目標群組的不拿掉（那是最後一份），寫出來（獨立查核第 2 輪 1）', async () => {
  const t = setup(two());
  t.core.pick(T('9101'), 'toggle');
  await t.core.transfer('move', 'g2');
  t.groups[0]!.items = t.groups[0]!.items.filter((x) => x !== T('9101')); // 另一台移除了
  assert.equal(await t.offer()!.undo(), true);
  assert.deepEqual(t.groups[1]!.items, [T('9105'), T('9101')], '「持有」的還在');
  assert.ok(!t.calls.includes('remove g2 TW:9101'));
  assert.equal(t.said.at(-1), '原群組已經沒有其中 1 檔（另一台裝置改過），留在「持有」');
});

test('目標群組滿了、要放的那一檔正等著從那裡移除：複製過去只是不移除，不算多一檔（獨立查核第 2 輪 4）', async () => {
  const groups = two();
  groups[1]!.items = [T('9101'), ...Array.from({ length: MAX_ITEMS - 1 }, (_, i) => T(String(10000 + i)))];
  const t = setup(groups);
  t.access.removeItems('g2', [T('9101')]);
  t.core.pick(T('9101'), 'toggle');
  assert.equal((await t.core.transfer('copy', 'g2')).ok, true, t.said.join('|'));
  assert.equal(t.access.groups()[1]!.items.length, MAX_ITEMS, '9101 又看得到了');
  t.removals.at(-1)!.sendNow();
  assert.ok(t.groups[1]!.items.includes(T('9101')), '沒有被移除');
});
