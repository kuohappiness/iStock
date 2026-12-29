// 自動群組（docs/tasks/watchlist-editing.md 第 5 段）：主程式照說明書建好提供者（apps/web/src/data/auto-groups.ts），
// 自選股模組只從 autoGroups() 拿來顯示、不認得是哪個模組（WL-5-3）。測試用的代號是虛構的 91xx（SIM 市場）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import type { GroupContext, GroupProviderFactory, InstrumentId } from '@istock/sdk';
import { AUTO_GROUP_MAX, AutoGroups, autoGroupId, cleanItems, isAutoGroupId } from '../src/data/auto-groups.ts';

const repo = new URL('../../../', import.meta.url);
const S = (n: number) => `SIM:${9100 + n}` as InstrumentId;
const context = () => ({ data: {} as GroupContext['data'], settings: {} as GroupContext['settings'] });

test('WL-5-3 一個測試用的模組提供群組：照說明書的順序列出、內容照它給的換，自選股模組那一邊什麼都不用改', async () => {
  let changes = 0;
  const store = new AutoGroups(() => { changes++; });
  const setters: Record<string, (items: readonly InstrumentId[]) => void> = {};
  const factory = (key: string): GroupProviderFactory => (ctx) => { setters[key] = ctx.setItems; ctx.setItems([S(1)]); return { dispose: () => { delete setters[key]; } }; };
  // 第二個先載入好：列出來的順序還是照說明書
  const types = [{ module: 'test.held', id: 'held', title: '測試甲' }, { module: 'test.picks', id: 'picks', title: '測試乙' }];
  const load = async (t: { id: string }) => { if (t.id === 'held') await new Promise((r) => setTimeout(r, 20)); return factory(t.id); };
  await store.start(types, load, context);
  assert.deepEqual(store.views().map((g) => [g.id, g.name, g.auto, g.revision]), [
    ['auto:test.held/held', '測試甲', 'test.held', 0],
    ['auto:test.picks/picks', '測試乙', 'test.picks', 0],
  ]);
  const before = changes;
  setters.picks!([S(3), S(2)]);
  assert.deepEqual(store.views()[1]!.items, [S(3), S(2)]);
  assert.equal(changes, before + 1);
  setters.picks!([S(3), S(2)]);
  assert.equal(changes, before + 1, '一樣的內容不通知');
  store.dispose();
  assert.deepEqual(store.views(), []);
  assert.deepEqual(Object.keys(setters), []);
});

test('載入失敗、建立丟錯的只少那一組（建立途中給的內容不先顯示）；收掉之後再叫 setItems 不理', async () => {
  const errors = console.error;
  console.error = () => {};
  try {
    const seen: string[][] = [];
    const store = new AutoGroups(() => seen.push(store.views().map((g) => g.id)));
    let late: ((items: readonly InstrumentId[]) => void) | undefined;
    const types = [{ module: 'a', id: 'x', title: '甲' }, { module: 'b', id: 'y', title: '乙' }, { module: 'c', id: 'z', title: '丙' }];
    await store.start(types, async (t) => {
      if (t.id === 'x') throw new Error('載不到');
      if (t.id === 'y') return ((ctx) => { ctx.setItems([S(9)]); throw new Error('建不起來'); }) as GroupProviderFactory;
      return (ctx) => { ctx.setItems([S(1)]); late = ctx.setItems; return { dispose() {} }; };
    }, context);
    assert.deepEqual(store.views().map((g) => g.id), ['auto:c/z']);
    assert.deepEqual(store.views()[0]!.items, [S(1)], '建立途中給的內容建好之後照用');
    assert.ok(seen.every((ids) => !ids.includes('auto:b/y')), '建立丟錯的那一組從沒出現過');
    store.dispose();
    late!([S(1)]);
    assert.deepEqual(store.views(), []);
  } finally { console.error = errors; }
});

test('提供者給的內容不信任：格式不對的略過、重複的只留第一個、最多 500 檔', () => {
  assert.deepEqual(cleanItems([S(1), 5, 'nope', 'XX:1', 'SIM:9 1', 'SIM:/x', S(1), S(2), null]), [S(1), S(2)]);
  assert.deepEqual(cleanItems('SIM:9101'), []);
  assert.equal(cleanItems(Array.from({ length: 600 }, (_, i) => `SIM:${i}`)).length, AUTO_GROUP_MAX);
});

test('自動群組的 id 不會撞到伺服器的群組 id（伺服器的只有英數與 _ -）', () => {
  const id = autoGroupId('istock.recent', 'recent');
  assert.equal(id, 'auto:istock.recent/recent');
  assert.ok(isAutoGroupId(id));
  assert.ok(!/^[A-Za-z0-9_-]{1,64}$/.test(id));
  assert.ok(!isAutoGroupId('g1') && !isAutoGroupId(undefined));
});

test('WL-5-3 自選股模組的程式不認得提供群組的模組：不提「最近看過」與它的模組，只叫 autoGroups()', () => {
  const dir = new URL('modules/watchlist/src/', repo);
  const code = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(new URL(f, dir), 'utf8').replace(/\/\/.*$/gm, '')).join('\n');
  assert.match(code, /autoGroups\(\)/);
  assert.doesNotMatch(code, /最近看過|istock\.recent|onViewed/);
  // 最近看過是另一個模組，用說明書提供群組
  const manifest = JSON.parse(readFileSync(new URL('modules/recent/manifest.json', repo), 'utf8'));
  assert.deepEqual(manifest.provides.groups, [{ id: 'recent', title: '最近看過' }]);
  assert.ok(manifest.activation.includes('group:recent'));
});

test('AC-3-1 private 的群組：views() 只有名稱與自己的面板，看不到裡面有哪幾檔；full() 給主程式訂行情；setShown 藏起來就兩邊都沒有', async () => {
  let changes = 0;
  const store = new AutoGroups(() => { changes++; });
  let held!: GroupContext;
  const types = [{ module: 'test.held', id: 'held', title: '測試甲', panel: 'held', private: true }, { module: 'test.recent', id: 'recent', title: '測試乙' }];
  await store.start(types, async (t) => (ctx) => { if (t.id === 'held') held = ctx; ctx.setItems([S(1), S(2)]); return { dispose() {} }; }, context);
  const id = 'auto:test.held/held';
  assert.deepEqual(store.views()[0], { id, name: '測試甲', revision: 0, live: 'auto', items: [], auto: 'test.held', panel: 'held', private: true });
  assert.ok(!JSON.stringify(store.views()[0]).includes('SIM:'));
  assert.deepEqual(store.full()[0], { id, items: [S(1), S(2)], private: true });
  // 沒寫的和以前一樣：多的欄位一個都沒有
  assert.deepEqual(store.views()[1], { id: 'auto:test.recent/recent', name: '測試乙', revision: 0, live: 'auto', items: [S(1), S(2)], auto: 'test.recent' });
  const before = changes;
  held.setItems([S(3)]);
  assert.deepEqual([store.full()[0]!.items, changes], [[S(3)], before + 1]);
  held.setShown(false);
  assert.deepEqual([store.views().map((g) => g.id), store.full().map((g) => g.id), store.has(id)], [['auto:test.recent/recent'], ['auto:test.recent/recent'], false]);
  held.setShown(true);
  assert.equal(store.has(id), true);
  store.dispose();
  assert.deepEqual(store.full(), []);
});
