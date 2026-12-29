// 自動群組（docs/tasks/watchlist-editing.md 第 5 段）：auto.ts 的「複製成一般群組」與名稱。
// 主程式換成記憶體裡的假的（照伺服器的批次指令：已經在的跳過、被擋就整批不加）；預期值都是寫死的。測試用的代號是虛構的 91xx。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentId, WatchlistAccess, WatchlistGroupView, WatchlistResult } from '@istock/sdk';
import { canCopy, copyAutoGroup, copyName, copyText, isAuto, shownGroups } from '../src/auto.ts';

const T = (code: string): InstrumentId => `TW:${code}`;

function fake(options: { createFails?: string; reject?: string } = {}) {
  const groups: { id: string; name: string; items: InstrumentId[] }[] = [{ id: 'g1', name: '觀察', items: [T('9101')] }];
  const auto: WatchlistGroupView = { id: 'auto:test.module/recent', name: '最近看過', revision: 0, live: 'auto', items: [T('9103'), T('9101'), T('9102')], auto: 'test.module' };
  const calls: string[] = [];
  const access = {
    groups: (): WatchlistGroupView[] => groups.map((g) => ({ id: g.id, name: g.name, revision: 1, live: 'auto' as const, items: [...g.items] })),
    autoGroups: () => [auto],
    async createGroup(name: string): Promise<WatchlistResult & { groupId?: string }> {
      calls.push('createGroup');
      if (options.createFails) return { ok: false, reason: options.createFails };
      groups.push({ id: 'new1', name, items: [] });
      return { ok: true, groupId: 'new1' };
    },
    async add(): Promise<WatchlistResult> { calls.push('add'); return { ok: false, reason: '不該一檔一檔加' }; },
    async addItems(groupId: string, ids: readonly InstrumentId[]): Promise<WatchlistResult> {
      calls.push(`addItems ${ids.length}`);
      const g = groups.find((x) => x.id === groupId);
      if (!g) return { ok: false, reason: 'unknownGroup' };
      if (options.reject) return { ok: false, reason: options.reject };
      const added = ids.filter((id) => !g.items.includes(id));
      g.items.push(...added);
      return { ok: true, items: added };
    },
  } as unknown as WatchlistAccess;
  return { access, groups, auto, calls };
}

test('shownGroups：一般群組在前、自動群組在後；isAuto 只認自動群組', () => {
  const { access } = fake();
  assert.deepEqual(shownGroups(access).map((g) => g.id), ['g1', 'auto:test.module/recent']);
  assert.deepEqual(shownGroups(access).map(isAuto), [false, true]);
  assert.equal(isAuto(undefined), false);
});

test('WL-5-1（核心那一半）：複製成一般群組照順序一次加進去（一個批次指令）；來源再變時複製出來的不變', async () => {
  const { access, groups, auto, calls } = fake();
  const r = await copyAutoGroup(access, auto);
  assert.deepEqual(r, { ok: true, groupId: 'new1', added: 3, total: 3 });
  assert.deepEqual(calls, ['createGroup', 'addItems 3']);
  assert.deepEqual(groups[1], { id: 'new1', name: '最近看過（複製）', items: [T('9103'), T('9101'), T('9102')] });
  (auto as { items: InstrumentId[] }).items = [T('9104')];
  assert.deepEqual(groups[1]!.items, [T('9103'), T('9101'), T('9102')]);
  assert.equal(copyText(r, '最近看過（複製）'), '已複製成「最近看過（複製）」，3 檔');
});

test('複製：新增群組被擋時什麼都沒建；加入被擋時留下空的新群組、寫出原因；來源是空的只建群組', async () => {
  const full = fake({ createFails: 'tooManyGroups' });
  const r1 = await copyAutoGroup(full.access, full.auto);
  assert.deepEqual(r1, { ok: false, added: 0, total: 3, reason: 'tooManyGroups' });
  assert.equal(full.groups.length, 1);
  assert.equal(copyText(r1, 'x'), '沒有複製：群組太多了（最多 50 個）');
  const stuck = fake({ reject: 'tooManyItems' });
  const r2 = await copyAutoGroup(stuck.access, stuck.auto);
  assert.deepEqual(r2, { ok: false, groupId: 'new1', added: 0, total: 3, reason: 'tooManyItems' });
  assert.deepEqual(stuck.groups[1]!.items, []);
  assert.match(copyText(r2, 'x'), /^建好了「x」，但股票沒加進去：這個群組滿了/);
  const empty = fake();
  (empty.auto as { items: InstrumentId[] }).items = [];
  assert.deepEqual(await copyAutoGroup(empty.access, empty.auto), { ok: true, groupId: 'new1', added: 0, total: 0 });
  assert.deepEqual(empty.calls, ['createGroup']);
  // 沒等到回應：不知道做了沒，不寫成「沒有複製」（獨立查核第 1 輪 9）
  assert.equal(copyText({ ok: false, added: 0, total: 3, reason: '伺服器沒有回應' }, 'x'), '不確定有沒有複製（伺服器沒有回應），請看一下群組清單');
  assert.match(copyText({ ok: false, groupId: 'new1', added: 0, total: 3, reason: '伺服器沒有回應' }, 'x'), /^建好了「x」，不確定股票加進去了沒/);
});

test('copyName：加「（複製）」，太長的把原本的名稱截短到 50 個字以內', () => {
  assert.equal(copyName('最近看過'), '最近看過（複製）');
  const long = copyName('長'.repeat(60));
  assert.equal([...long].length, 50);
  assert.ok(long.endsWith('（複製）'));
});

test('AC-3-9 不給看內容的群組（private）不能複製成一般群組：按鈕不出現，直接叫也一個指令都不送', async () => {
  const { access, auto, calls } = fake();
  assert.equal(canCopy(auto), true);
  const secret: WatchlistGroupView = { ...auto, items: [], private: true };
  assert.equal(canCopy(secret), false);
  assert.equal(canCopy(access.groups()[0]), false);
  assert.equal((await copyAutoGroup(access, secret)).ok, false);
  assert.deepEqual(calls, []);
});
