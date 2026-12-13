// 自選股編輯的核心（docs/tasks/watchlist-editing.md 第 1 段）：選取、手機與電腦兩種操作、移除與復原、移到／複製到、貼代號、排序存檔。
// 主程式換成記憶體裡的假的（照伺服器的規則：一組最多 500 檔、reorder 帶 revision、重複加當成做過了）；預期值都是寫死的。
// 測試用的代號是虛構的 91xx。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentId, PendingRemoval, WatchlistAccess, WatchlistGroupView, WatchlistResult } from '@istock/sdk';
import { EditCore, isRemoveKey, MAX_ITEMS, pickHow, Selection } from '../src/edit-core.ts';
import type { UndoOffer } from '../src/edit-core.ts';
import { parseCodes, pasteSummary, splitCodes } from '@istock/sdk';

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

interface FakeOptions {
  rejectAdd?: (groupId: string, id: InstrumentId) => string | undefined;
  removeFails?: string;
}

function fakeAccess(groups: Group[], options: FakeOptions = {}) {
  const calls: string[] = [];
  const removals: FakeRemoval[] = [];
  const find = (id: string | undefined) => groups.find((g) => g.id === id);
  // 伺服器的批次加入（第 5 段的 addItems、moveItems 的前半）：已經在的跳過；有一檔被擋或放不下就整批不加
  const serverAddMany = (g: Group, ids: readonly InstrumentId[]): WatchlistResult => {
    const fresh = [...new Set(ids)].filter((id) => !g.items.includes(id));
    for (const id of fresh) { const reject = options.rejectAdd?.(g.id, id); if (reject) return { ok: false, reason: reject }; }
    if (g.items.length + fresh.length > MAX_ITEMS) return { ok: false, reason: 'tooManyItems' };
    if (fresh.length) { g.items.push(...fresh); g.revision++; }
    return { ok: true, items: fresh };
  };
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
      return serverAddMany(g, [id]);
    },
    async addItems(groupId: string | undefined, ids: readonly InstrumentId[]): Promise<WatchlistResult> {
      const g = find(groupId);
      calls.push(`addItems ${groupId} ${ids.join(',')}`);
      if (!g) return { ok: false, reason: 'unknownGroup' };
      // 和主程式一樣：等著移除（還沒送）的那幾檔又加回來，就從那一批拿掉
      for (const r of removals) if (r.state === 'waiting' && r.groupId === g.id) r.instruments = r.instruments.filter((x) => !ids.includes(x));
      return serverAddMany(g, ids);
    },
    async remove(groupId: string, id: InstrumentId): Promise<WatchlistResult> {
      const g = find(groupId)!;
      calls.push(`remove ${groupId} ${id}`);
      g.items = g.items.filter((x) => x !== id);
      g.revision++;
      return { ok: true };
    },
    removeItems(groupId: string, instruments: readonly InstrumentId[], opts: { moveTo?: string } = {}): PendingRemoval {
      calls.push(`removeItems ${groupId} ${instruments.join(',')}${opts.moveTo ? ` moveTo ${opts.moveTo}` : ''}`);
      let resolve!: (o: WatchlistResult & { sent: boolean }) => void;
      const r: FakeRemoval = {
        groupId, instruments: [...instruments], state: 'waiting',
        outcome: new Promise((res) => { resolve = res; }),
        undo: () => { if (r.state !== 'waiting') return false; r.state = 'undone'; resolve({ ok: false, reason: 'undone', sent: false }); return true; },
        sendNow: () => {
          if (r.state !== 'waiting') return;
          r.state = 'sent';
          const g = find(groupId)!;
          calls.push(`  send ${opts.moveTo === undefined ? `removeItems ${groupId}` : `moveItems ${groupId}→${opts.moveTo}`} ${r.instruments.join(',')}`);
          if (options.removeFails) { resolve({ ok: false, reason: options.removeFails, sent: true }); return; }
          // 移到（moveItems）：伺服器一步做完，目標不在、有一檔被擋或放不下就整批不做
          if (opts.moveTo !== undefined) {
            const target = find(opts.moveTo);
            const x = target ? serverAddMany(target, r.instruments) : { ok: false, reason: 'unknownGroup' };
            if (!x.ok) { resolve({ ok: false, reason: x.reason ?? '', sent: true }); return; }
          }
          g.items = g.items.filter((x) => !r.instruments.includes(x));
          g.revision++;
          resolve({ ok: true, sent: true });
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

function setup(groups: Group[], options: FakeOptions = {}) {
  const fake = fakeAccess(groups, options);
  const said: string[] = [];
  let offer: UndoOffer | undefined;
  let group = 'g1';
  const core = new EditCore(fake.access, {
    group: () => group,
    order: () => fake.access.groups().find((g) => g.id === group)!.items,
    selectionChanged: () => {},
    offer: (o) => { offer = o; },
    say: (t) => { said.push(t); },
  });
  return { ...fake, core, said, offer: () => offer, show: (id: string) => { group = id; } };
}
const two = (): Group[] => [
  { id: 'g1', name: '觀察', revision: 1, items: ORDER.slice(0, 5) },
  { id: 'g2', name: '持有', revision: 1, items: [T('9105')] },
];
const settle = () => new Promise((r) => setImmediate(r));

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
    t.core.dispose();
    runs.push(t.calls);
  }
  assert.deepEqual(runs[0], [
    'removeItems g1 TW:9102,TW:9103,TW:9104',
    '  send removeItems g1 TW:9102,TW:9103,TW:9104',
    'removeItems g1 TW:9101,TW:9105 moveTo g2',
    '  send moveItems g1→g2 TW:9101,TW:9105',
  ]);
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

test('WL-1-3 移到：目標群組加入被擋（第二檔被擋）時，兩組都不動（伺服器一步做完）；寫出原因', async () => {
  const t = setup(two(), { rejectAdd: (_g, id) => (id === T('9102') ? 'tooManyItems' : undefined) });
  for (const id of [T('9101'), T('9102'), T('9103')]) t.core.pick(id, 'toggle');
  assert.equal((await t.core.transfer('move', 'g2')).ok, true, '先藏起來、等 10 秒');
  assert.deepEqual(t.groups[1]!.items, [T('9105')], '10 秒內什麼都還沒送');
  t.removals.at(-1)!.sendNow();
  await settle();
  assert.deepEqual(t.calls.slice(1), ['  send moveItems g1→g2 TW:9101,TW:9102,TW:9103'], '一個指令');
  assert.deepEqual(t.groups[0]!.items, ORDER.slice(0, 5));
  assert.deepEqual(t.groups[1]!.items, [T('9105')], '目標群組一檔都沒加');
  assert.equal(t.said.at(-1), '沒有移到「持有」：這個群組滿了（最多 500 檔）');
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

test('移到：已經在目標群組的不重複加，原群組照樣移除；10 秒內按復原什麼都沒送，兩個群組都不變', async () => {
  const t = setup(two());
  for (const id of [T('9104'), T('9105')]) t.core.pick(id, 'toggle');
  assert.equal((await t.core.transfer('move', 'g2')).ok, true);
  assert.equal(t.offer()?.text, '已移 2 檔到「持有」（1 檔已經在了）');
  assert.deepEqual(t.access.groups()[0]!.items, [T('9101'), T('9102'), T('9103')], '原群組的那兩檔藏起來');
  assert.equal(await t.offer()!.undo(), true);
  assert.deepEqual(t.groups[0]!.items, ORDER.slice(0, 5), '原群組都在');
  assert.deepEqual(t.groups[1]!.items, [T('9105')], '目標群組沒動');
  assert.deepEqual(t.calls, ['removeItems g1 TW:9104,TW:9105 moveTo g2'], '只有排了一批，什麼都沒送');
  // 再移一次、時間到：9104 加進去，9105 已經在了照樣從原群組移除
  t.core.pick(T('9104'), 'toggle');
  t.core.pick(T('9105'), 'toggle');
  await t.core.transfer('move', 'g2');
  t.removals.at(-1)!.sendNow();
  assert.deepEqual(t.groups[0]!.items, [T('9101'), T('9102'), T('9103')]);
  assert.deepEqual(t.groups[1]!.items, [T('9105'), T('9104')]);
});

test('複製到：只加進目標群組，原群組不動、沒有復原的提示', async () => {
  const t = setup(two());
  for (const id of [T('9101'), T('9105')]) t.core.pick(id, 'toggle');
  assert.equal((await t.core.transfer('copy', 'g2')).ok, true);
  assert.deepEqual(t.calls, ['addItems g2 TW:9101'], '已經在的不送，一個指令');
  assert.equal(t.offer(), undefined);
  assert.equal(t.said.at(-1), '已複製 2 檔到「持有」（1 檔已經在了）');
  assert.deepEqual(t.groups[0]!.items, ORDER.slice(0, 5));
});

test('貼上的加入：一個批次指令，已經在的跳過（照伺服器回的算）；群組不在了就不送，不會跑到別的群組；被擋就一檔都沒加', async () => {
  const t = setup(two());
  const r = await t.core.add('g2', [T('9106'), T('9105'), T('9107')]);
  assert.deepEqual(r, { added: [T('9106'), T('9107')], already: [T('9105')] });
  assert.deepEqual(t.calls, ['addItems g2 TW:9106,TW:9105,TW:9107']);
  // 畫面上還沒看到、伺服器上已經有的（另一台剛加的，變動還沒推到）：伺服器說沒加，算已經在（第 3 段的建議 ②）
  t.groups[0]!.items.push(T('9107'));
  assert.deepEqual(await t.core.add('g1', [T('9107')]), { added: [], already: [T('9107')] });
  const rejected = setup(two(), { rejectAdd: (_g, id) => (id === T('9107') ? 'badInstrument' : undefined) });
  assert.deepEqual(await rejected.core.add('g2', [T('9106'), T('9107')]), { added: [], already: [], failed: { id: T('9106'), reason: 'badInstrument' } });
  assert.deepEqual(rejected.groups[1]!.items, [T('9105')]);
  t.groups.splice(1, 1);
  const calls = t.calls.length;
  const r2 = await t.core.add('g2', [T('9101')]);
  assert.deepEqual(r2, { added: [], already: [], failed: { id: T('9101'), reason: 'unknownGroup' } });
  assert.equal(t.calls.length, calls, '不送');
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

test('移除送出去了卻沒成（例如沒連上）：提示收起來，寫出原因', async () => {
  const t = setup(two(), { removeFails: '沒有連上伺服器' });
  t.core.pick(T('9101'), 'toggle');
  t.core.pick(T('9102'), 'toggle');
  const removal = t.core.remove()!;
  removal.sendNow();
  await removal.outcome;
  await new Promise((r) => setImmediate(r));
  assert.equal(t.offer(), undefined);
  assert.equal(t.said.at(-1), '沒有移除：沒有連上伺服器');
  // 送出去了、沒等到回應：不知道做了沒，不寫成「沒有移除」（獨立查核第 2 輪）
  const u = setup(two(), { removeFails: '伺服器沒有回應' });
  u.core.pick(T('9101'), 'toggle');
  const again = u.core.remove()!;
  again.sendNow();
  await again.outcome;
  await new Promise((r) => setImmediate(r));
  assert.equal(u.said.at(-1), '不確定有沒有移除（伺服器沒有回應），請看一下這個群組');
  const m = setup(two(), { removeFails: '伺服器沒有回應' });
  m.core.pick(T('9101'), 'toggle');
  await m.core.transfer('move', 'g2');
  m.removals.at(-1)!.sendNow();
  await m.removals.at(-1)!.outcome;
  await new Promise((r) => setImmediate(r));
  assert.equal(m.said.at(-1), '不確定有沒有移到「持有」（伺服器沒有回應），請看一下兩個群組');
});

test('移到之後已經送出去了才按復原：復原不了、寫出來，股票在目標群組', async () => {
  const t = setup(two());
  t.core.pick(T('9101'), 'toggle');
  await t.core.transfer('move', 'g2');
  const offer = t.offer()!;
  t.removals.at(-1)!.sendNow();
  assert.equal(await offer.undo(), false);
  assert.equal(t.said.at(-1), '已經送出去了，復原不了');
  assert.deepEqual(t.groups[1]!.items, [T('9105'), T('9101')]);
});

test('移到之後按復原、馬上又移一次：復原沒有要回頭拿掉的，第二次照常（獨立查核第 2 輪 1、第 3 輪 1）', async () => {
  const t = setup(two());
  t.core.pick(T('9101'), 'toggle');
  t.core.pick(T('9102'), 'toggle');
  await t.core.transfer('move', 'g2');
  t.groups[0]!.items = t.groups[0]!.items.filter((x) => x !== T('9101')); // 另一台把原群組的 9101 移除了
  assert.equal(await t.offer()!.undo(), true);
  assert.deepEqual(t.groups[1]!.items, [T('9105')], '目標群組沒有要拿掉的');
  assert.ok(!t.calls.some((c) => c.startsWith('remove ')), t.calls.join('|'));
  t.core.pick(T('9102'), 'toggle');
  assert.equal((await t.core.transfer('move', 'g2')).ok, true);
  t.removals.at(-1)!.sendNow();
  assert.deepEqual(t.groups[1]!.items, [T('9105'), T('9102')]);
  assert.ok(!t.groups[0]!.items.includes(T('9102')));
});

test('移到之後換到別的群組：等著的移到現在送（打開目標群組看得到）；等著的移除照樣等', async () => {
  const t = setup(two());
  t.core.pick(T('9101'), 'toggle');
  t.core.remove();
  t.core.groupChanged();
  assert.equal(t.removals.at(-1)!.state, 'waiting', '移除不受換群組影響');
  t.core.pick(T('9102'), 'toggle');
  await t.core.transfer('move', 'g2');
  assert.deepEqual(t.removals.map((r) => r.state), ['sent', 'waiting'], '新的開始時上一個送出');
  t.core.groupChanged();
  assert.equal(t.removals.at(-1)!.state, 'sent');
  assert.deepEqual(t.groups[1]!.items, [T('9105'), T('9102')]);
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
