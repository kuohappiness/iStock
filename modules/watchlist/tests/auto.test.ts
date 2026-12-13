// 自動群組（docs/tasks/watchlist-editing.md 第 5 段）：auto.ts 的「複製成一般群組」與名稱。
// 主程式換成記憶體裡的假的（照伺服器的規則：一組最多 500 檔、已經在的回 duplicate）；預期值都是寫死的。測試用的代號是虛構的 91xx。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentId, WatchlistAccess, WatchlistGroupView, WatchlistResult } from '@istock/sdk';
import { copyAutoGroup, copyName, copyText, isAuto, shownGroups } from '../src/auto.ts';

const T = (code: string): InstrumentId => `TW:${code}`;

function fake(options: { createFails?: string; rejectAt?: number } = {}) {
  const groups: { id: string; name: string; items: InstrumentId[] }[] = [{ id: 'g1', name: '觀察', items: [T('9101')] }];
  const auto: WatchlistGroupView = { id: 'auto:test.module/recent', name: '最近看過', revision: 0, live: 'auto', items: [T('9103'), T('9101'), T('9102')], auto: 'test.module' };
  let adds = 0;
  const access = {
    groups: (): WatchlistGroupView[] => groups.map((g) => ({ id: g.id, name: g.name, revision: 1, live: 'auto' as const, items: [...g.items] })),
    autoGroups: () => [auto],
    async createGroup(name: string): Promise<WatchlistResult & { groupId?: string }> {
      if (options.createFails) return { ok: false, reason: options.createFails };
      groups.push({ id: 'new1', name, items: [] });
      return { ok: true, groupId: 'new1' };
    },
    async add(groupId: string, id: string): Promise<WatchlistResult> {
      const g = groups.find((x) => x.id === groupId);
      if (!g) return { ok: false, reason: 'unknownGroup' };
      if (++adds === options.rejectAt) return { ok: false, reason: 'tooManyItems' };
      g.items.push(id as InstrumentId);
      return { ok: true };
    },
  } as unknown as WatchlistAccess;
  return { access, groups, auto };
}

test('shownGroups：一般群組在前、自動群組在後；isAuto 只認自動群組', () => {
  const { access } = fake();
  assert.deepEqual(shownGroups(access).map((g) => g.id), ['g1', 'auto:test.module/recent']);
  assert.deepEqual(shownGroups(access).map(isAuto), [false, true]);
  assert.equal(isAuto(undefined), false);
});

test('WL-5-1（核心那一半）：複製成一般群組照順序加進去；來源再變時複製出來的不變', async () => {
  const { access, groups, auto } = fake();
  const r = await copyAutoGroup(access, auto);
  assert.deepEqual(r, { ok: true, groupId: 'new1', added: 3, total: 3 });
  assert.deepEqual(groups[1], { id: 'new1', name: '最近看過（複製）', items: [T('9103'), T('9101'), T('9102')] });
  (auto as { items: InstrumentId[] }).items = [T('9104')];
  assert.deepEqual(groups[1]!.items, [T('9103'), T('9101'), T('9102')]);
  assert.equal(copyText(r, '最近看過（複製）'), '已複製成「最近看過（複製）」，3 檔');
});

test('複製：新增群組被擋時什麼都沒建；加到一半被擋時停下、留著已經加的', async () => {
  const full = fake({ createFails: 'tooManyGroups' });
  const r1 = await copyAutoGroup(full.access, full.auto);
  assert.deepEqual(r1, { ok: false, added: 0, total: 3, reason: 'tooManyGroups' });
  assert.equal(full.groups.length, 1);
  assert.equal(copyText(r1, 'x'), '沒有複製：群組太多了（最多 50 個）');
  const half = fake({ rejectAt: 2 });
  const r2 = await copyAutoGroup(half.access, half.auto);
  assert.deepEqual(r2, { ok: false, groupId: 'new1', added: 1, total: 3, reason: 'tooManyItems' });
  assert.deepEqual(half.groups[1]!.items, [T('9103')]);
  assert.match(copyText(r2, 'x'), /^複製了 1 檔，2 檔沒加進去：/);
});

test('copyName：加「（複製）」，太長的把原本的名稱截短到 50 個字以內', () => {
  assert.equal(copyName('最近看過'), '最近看過（複製）');
  const long = copyName('長'.repeat(60));
  assert.equal([...long].length, 50);
  assert.ok(long.endsWith('（複製）'));
});
