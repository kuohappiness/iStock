// ☆ 加入自選股的規則（docs/tasks/watchlist-editing.md 第 3 段）：star-core.ts。
// 主程式換成記憶體裡的假的（照伺服器的規則：已經在的 add 回 duplicate、沒有群組時先建一個）；預期值都是寫死的。
// 報價面板與手機版面的程式沒有自選股的規則（WL-3-3）在 apps/web/tests/widgets.test.ts。測試用的代號是虛構的 91xx。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentId, WatchlistAccess, WatchlistGroupView, WatchlistResult } from '@istock/sdk';
import { addToNewGroup, changeGroup, clickStar, groupsWith, setInGroup } from '../src/star-core.ts';

const T = (code: string): InstrumentId => `TW:${code}`;
interface Group { id: string; name: string; items: InstrumentId[] }

function fakeAccess(groups: Group[], options: { current?: string; rejectAdd?: (groupId: string) => string | undefined; auto?: Group[] } = {}) {
  const calls: string[] = [];
  const find = (id: string | undefined) => groups.find((g) => g.id === id);
  let seq = 0;
  const access = {
    groups: (): WatchlistGroupView[] => groups.map((g) => ({ id: g.id, name: g.name, revision: 1, live: 'auto' as const, items: [...g.items] })),
    autoGroups: (): WatchlistGroupView[] => (options.auto ?? []).map((g) => ({ id: g.id, name: g.name, revision: 0, live: 'auto' as const, items: [...g.items], auto: 'test.module' })),
    current: () => (find(options.current) || options.auto?.some((g) => g.id === options.current) ? options.current : groups[0]?.id),
    async add(groupId: string | undefined, id: string): Promise<WatchlistResult> {
      calls.push(`add ${groupId} ${id}`);
      let g = find(groupId ?? groups[0]?.id);
      if (!g && groupId === undefined) { g = { id: `new${++seq}`, name: '自選股', items: [] }; groups.push(g); calls.push(`createGroup ${g.id}`); }
      if (!g) return { ok: false, reason: 'unknownGroup' };
      if (g.items.includes(id as InstrumentId)) return { ok: false, reason: 'duplicate' };
      const reject = options.rejectAdd?.(g.id);
      if (reject) return { ok: false, reason: reject };
      g.items.push(id as InstrumentId);
      return { ok: true };
    },
    async remove(groupId: string, id: InstrumentId): Promise<WatchlistResult> {
      calls.push(`remove ${groupId} ${id}`);
      const g = find(groupId)!;
      g.items = g.items.filter((x) => x !== id);
      return { ok: true };
    },
    // 改群組（第 5 段）：removeItems 的 moveTo 馬上送 → 伺服器的 moveItems 一步做完；to 不在、放不下就兩組都不動
    removeItems(groupId: string, ids: readonly InstrumentId[], opts: { moveTo?: string } = {}) {
      let resolve!: (o: WatchlistResult & { sent: boolean }) => void;
      const outcome = new Promise<WatchlistResult & { sent: boolean }>((r) => { resolve = r; });
      return {
        outcome,
        undo: () => false,
        sendNow: () => {
          calls.push(`moveItems ${groupId}→${opts.moveTo} ${ids.join(',')}`);
          const to = find(opts.moveTo);
          if (!to) { resolve({ ok: false, reason: 'unknownGroup', sent: true }); return; }
          const reject = options.rejectAdd?.(to.id);
          if (reject) { resolve({ ok: false, reason: reject, sent: true }); return; }
          for (const id of ids) if (!to.items.includes(id)) to.items.push(id);
          const g = find(groupId);
          if (g) g.items = g.items.filter((x) => !ids.includes(x));
          resolve({ ok: true, sent: true });
        },
      };
    },
    async createGroup(name: string): Promise<WatchlistResult & { groupId?: string }> {
      const id = `new${++seq}`;
      calls.push(`createGroup ${id}`);
      groups.push({ id, name, items: [] });
      return { ok: true, groupId: id };
    },
  } as unknown as WatchlistAccess;
  return { access, calls, items: (id: string) => find(id)?.items };
}
const three = (): Group[] => [
  { id: 'g1', name: '觀察', items: [T('9101')] },
  { id: 'g2', name: '持有', items: [] },
  { id: 'g3', name: '電子', items: [] },
];

test('WL-3-1 ☆ 空心時點一下：加進目前的群組（☆ 變實心）；在提示上改到另一組後，只在那一組裡', async () => {
  const t = fakeAccess(three(), { current: 'g2' });
  assert.deepEqual(groupsWith(t.access, T('9102')), []);
  const r = await clickStar(t.access, T('9102'));
  assert.deepEqual(r, { kind: 'added', groupId: 'g2', name: '持有' });
  assert.deepEqual(groupsWith(t.access, T('9102')), ['g2']);
  // 改群組：一個搬移的指令（伺服器一步做完）
  assert.deepEqual(await changeGroup(t.access, T('9102'), 'g2', 'g3'), { ok: true });
  assert.deepEqual(groupsWith(t.access, T('9102')), ['g3']);
  assert.deepEqual(t.calls, ['add g2 TW:9102', 'moveItems g2→g3 TW:9102']);
});

test('WL-3-2 ☆ 實心時點一下：回 open、沒有送任何指令；勾另外兩組後三組都有', async () => {
  const t = fakeAccess(three(), { current: 'g2' });
  assert.deepEqual(await clickStar(t.access, T('9101')), { kind: 'open' });
  assert.deepEqual(t.calls, []);
  assert.deepEqual(await setInGroup(t.access, T('9101'), 'g2', true), { ok: true });
  assert.deepEqual(await setInGroup(t.access, T('9101'), 'g3', true), { ok: true });
  assert.deepEqual(groupsWith(t.access, T('9101')), ['g1', 'g2', 'g3']);
  // 取消一組才會拿掉；已經是那個狀態的不送
  assert.deepEqual(await setInGroup(t.access, T('9101'), 'g3', true), { ok: true });
  assert.deepEqual(await setInGroup(t.access, T('9101'), 'g1', false), { ok: true });
  assert.deepEqual(groupsWith(t.access, T('9101')), ['g2', 'g3']);
  assert.deepEqual(t.calls, ['add g2 TW:9101', 'add g3 TW:9101', 'remove g1 TW:9101']);
});

test('改群組：新的那一組加不進去（滿了）時，原本那一組不拿掉', async () => {
  const t = fakeAccess(three(), { current: 'g2', rejectAdd: (g) => (g === 'g3' ? 'tooManyItems' : undefined) });
  await clickStar(t.access, T('9102'));
  assert.deepEqual(await changeGroup(t.access, T('9102'), 'g2', 'g3'), { ok: false, reason: 'tooManyItems' });
  assert.deepEqual(groupsWith(t.access, T('9102')), ['g2']);
});

test('改群組：新的那一組已經有這一檔（這台的清單可能是舊的）也照樣送一個搬移，伺服器決定；改到同一組什麼都不送', async () => {
  const t = fakeAccess(three(), { current: 'g2' });
  await clickStar(t.access, T('9102'));
  t.items('g3')!.push(T('9102'));
  t.calls.length = 0;
  assert.deepEqual(await changeGroup(t.access, T('9102'), 'g2', 'g2'), { ok: true });
  assert.deepEqual(t.calls, []);
  assert.deepEqual(await changeGroup(t.access, T('9102'), 'g2', 'g3'), { ok: true });
  assert.deepEqual(groupsWith(t.access, T('9102')), ['g3']);
  assert.deepEqual(t.calls, ['moveItems g2→g3 TW:9102']);
});

test('沒有任何群組時點 ☆、建立群組的回覆逾時：照實回失敗、不加到別的群組，☆ 還是空心（第 3 段的建議 ③）', async () => {
  const t = fakeAccess([{ id: 'other', name: '別台的', items: [] }]);
  const groups = t.access.groups.bind(t.access);
  // 這台看到的清單是空的（另一台剛建的「別台的」推播還沒到）、建立的回覆逾時
  (t.access as { groups: typeof groups }).groups = () => [];
  (t.access as { current: () => string | undefined }).current = () => undefined;
  (t.access as { createGroup: unknown }).createGroup = async () => ({ ok: false, reason: '伺服器沒有回應' });
  assert.deepEqual(await clickStar(t.access, T('9107')), { kind: 'failed', reason: '伺服器沒有回應' });
  assert.ok(!t.calls.some((c) => c.startsWith('add')), t.calls.join('|'));
  assert.deepEqual(t.items('other'), []);
});

test('沒有任何群組時點 ☆：先建一個「自選股」再加進去，提示寫這次建的那一組', async () => {
  const t = fakeAccess([]);
  const r = await clickStar(t.access, T('9103'));
  assert.deepEqual(r, { kind: 'added', groupId: 'new1', name: '自選股' });
  assert.deepEqual(groupsWith(t.access, T('9103')), ['new1']);
  assert.deepEqual(t.calls, ['createGroup new1', 'add new1 TW:9103']);
});

test('沒有任何群組時點 ☆、另一台同時也建了一組：提示寫的是這台建的那一組，不是清單上第一個有這一檔的', async () => {
  const t = fakeAccess([]);
  // 這台送出建立之前，另一台建了「別台的」並加進同一檔（推播先到）
  const create = t.access.createGroup.bind(t.access);
  (t.access as { createGroup: typeof create }).createGroup = async (name) => {
    const other = await create('別台的');
    await t.access.add(other.groupId, T('9103'));
    return create(name);
  };
  const r = await clickStar(t.access, T('9103'));
  assert.deepEqual(r, { kind: 'added', groupId: 'new2', name: '自選股' });
});

test('沒有任何群組時點 ☆、群組建好了這一檔卻加不進去：照實回失敗，不改加到別的群組', async () => {
  const t = fakeAccess([], { rejectAdd: (g) => (g === 'new1' ? 'unknownGroup' : undefined) });
  // 另一台這時也建了一組
  const create = t.access.createGroup.bind(t.access);
  (t.access as { createGroup: typeof create }).createGroup = async (name) => {
    const mine = await create(name);
    await create('別台的');
    return mine;
  };
  assert.deepEqual(await clickStar(t.access, T('9106')), { kind: 'failed', reason: 'unknownGroup' });
  assert.deepEqual(groupsWith(t.access, T('9106')), []);
  assert.ok(!t.calls.includes('add new2 TW:9106'));
});

test('加入被擋時回原因、☆ 還是空心；另一台剛加過（duplicate）當成實心、打開清單', async () => {
  const full = fakeAccess(three(), { current: 'g2', rejectAdd: () => 'tooManyItems' });
  assert.deepEqual(await clickStar(full.access, T('9102')), { kind: 'failed', reason: 'tooManyItems' });
  assert.deepEqual(groupsWith(full.access, T('9102')), []);
  // 畫面上的清單還沒更新（另一台剛加進 g2），伺服器那邊回 duplicate
  const t = fakeAccess(three(), { current: 'g2' });
  const access = { ...t.access, groups: () => t.access.groups().map((g) => ({ ...g, items: g.items.filter((x) => x !== T('9104')) })) } as WatchlistAccess;
  t.items('g2')!.push(T('9104'));
  assert.deepEqual(await clickStar(access, T('9104')), { kind: 'open' });
});

test('清單最下面新增群組：建好之後把這一檔放進去', async () => {
  const t = fakeAccess(three());
  const r = await addToNewGroup(t.access, T('9105'), '新的');
  assert.deepEqual(r, { ok: true, groupId: 'new1' });
  assert.deepEqual(groupsWith(t.access, T('9105')), ['new1']);
});

test('自動群組（第 5 段）：目前看的是自動群組時點 ☆ 直接打開清單、什麼都不送；「已加過」只看一般群組', async () => {
  const auto = [{ id: 'auto:test.module/recent', name: '最近看過', items: [T('9105')] }];
  const t = fakeAccess(three(), { current: 'auto:test.module/recent', auto });
  assert.deepEqual(await clickStar(t.access, T('9102')), { kind: 'open' });
  assert.deepEqual(t.calls, []);
  // 只在自動群組裡的那一檔不算加過：目前看一般群組時照常加進去
  const u = fakeAccess(three(), { current: 'g2', auto });
  assert.deepEqual(groupsWith(u.access, T('9105')), []);
  assert.deepEqual(await clickStar(u.access, T('9105')), { kind: 'added', groupId: 'g2', name: '持有' });
});
