// 1-4 說明書（docs/tasks/skeleton.md 第 1 段、docs/plans/core-formats.md 第 3、4 節）。
// 四個例子直接從草案的文件裡讀：草案改了，這裡跟著檢查。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkEntryExports, checkManifest } from '@istock/model/manifest';
import type { Manifest } from '@istock/model/manifest';

const draft = readFileSync(new URL('../../../docs/plans/core-formats.md', import.meta.url), 'utf8');
const examples = [...draft.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]!)).filter((j) => j.manifest !== undefined);
const byId = (id: string) => structuredClone(examples.find((m) => m.id === id));

test('草案第 3、4 節的四個例子都通過', () => {
  assert.deepEqual(examples.map((m) => m.id).sort(), ['istock.adapter-sim', 'istock.adapter-sinopac', 'istock.indicator-macd', 'istock.kline-chart']);
  for (const example of examples) {
    const result = checkManifest(example);
    assert.equal(result.ok, true, `${example.id}：${JSON.stringify(!result.ok && result.errors)}`);
  }
});

/** 改一份例子，檢查擋下、訊息指出是哪個欄位。 */
function rejects(base: string, change: (m: any) => void, path: string, message?: RegExp) {
  const manifest = byId(base);
  change(manifest);
  const result = checkManifest(manifest);
  assert.equal(result.ok, false, `應該擋下（${path}）`);
  if (result.ok) return;
  const hit = result.errors.find((e) => e.path === path && (!message || message.test(e.message)));
  assert.ok(hit, `錯誤要指出 ${path}，實際是 ${JSON.stringify(result.errors)}`);
}

test('缺必填的欄位', () => {
  for (const field of ['manifest', 'id', 'name', 'version', 'core', 'runsOn', 'activation', 'provides', 'entry']) {
    rejects('istock.indicator-macd', (m) => { delete m[field]; }, field);
  }
  rejects('istock.kline-chart', (m) => { delete m.provides.panels[0].linkable; }, 'provides.panels.0.linkable');
});

test('id 的格式不對', () => {
  for (const id of ['Istock.Macd', 'istock_macd', '.istock', 'istock..macd', 'istock macd', '']) {
    rejects('istock.indicator-macd', (m) => { m.id = id; }, 'id');
  }
  rejects('istock.indicator-macd', (m) => { m.provides.indicators[0].id = '1macd'; }, 'provides.indicators.0.id');
});

test('不認得的權限', () => {
  for (const permission of ['order.cancel', 'network:', 'network:Example.com', 'credentials:', 'everything']) {
    rejects('istock.indicator-macd', (m) => { m.permissions = [permission]; }, 'permissions.0', /不認得的權限/);
  }
  rejects('istock.indicator-macd', (m) => { m.permissions = ['credentials:apiKey']; }, 'permissions.0', /只給轉接器/);
  rejects('istock.adapter-sinopac', (m) => { m.permissions.push('credentials:password'); }, 'permissions.3', /沒有 password/);
});

test('runsOn 有 server 卻沒有 entry.server（反過來也擋）', () => {
  rejects('istock.indicator-macd', (m) => { delete m.entry.server; }, 'entry.server', /runsOn 有 server/);
  rejects('istock.kline-chart', (m) => { m.entry.server = 'src/index.ts'; }, 'entry.server', /runsOn 沒有 server/);
  rejects('istock.indicator-macd', (m) => { m.entry.device = '../other/index.ts'; }, 'entry.device');
});

test('轉接器以外的模組同時要 network 與即時行情', () => {
  rejects('istock.kline-chart', (m) => { m.permissions = ['network:example.com']; }, 'permissions.0', /network/);
  // 只要歷史或快照的可以連外；轉接器本來就連外又給即時行情。
  const history = byId('istock.indicator-macd');
  history.permissions = ['network:example.com'];
  assert.equal(checkManifest(history).ok, true);
  const adapter = byId('istock.adapter-sinopac');
  adapter.requires = [{ type: 'trade', v: 0, mode: 'live' }];
  assert.equal(checkManifest(adapter).ok, true);
});

test('其他會擋下的寫法', () => {
  rejects('istock.indicator-macd', (m) => { m.colour = 'red'; }, '（整份）', /不認得的欄位：colour/);
  rejects('istock.kline-chart', (m) => { m.activation = ['panel:chart']; }, 'activation.0', /沒有 chart/);
  rejects('istock.kline-chart', (m) => { m.process = 'separate'; }, 'process');
  rejects('istock.adapter-sim', (m) => { m.provides.adapter.capabilities[0].uses = { connections: 1 }; }, 'provides.adapter.capabilities.0.uses.connections');
  rejects('istock.adapter-sim', (m) => { m.provides.adapter.capabilities[0].name = 'order.cancel'; }, 'provides.adapter.capabilities.0.name');
  rejects('istock.indicator-macd', (m) => { m.version = '1.0'; }, 'version');
  rejects('istock.indicator-macd', (m) => { m.provides = {}; }, 'provides', /至少/);
});

test('進入點少匯出或多匯出一個說明書裡的名稱', () => {
  const macd = checkManifest(byId('istock.indicator-macd'));
  assert.ok(macd.ok);
  const manifest = macd.manifest as Manifest;
  const fn = () => undefined;
  assert.deepEqual(checkEntryExports(manifest, 'server', { indicators: { macd: fn } }), []);
  assert.deepEqual(checkEntryExports(manifest, 'device', { indicators: { macd: fn } }), []);
  assert.match(checkEntryExports(manifest, 'server', { indicators: {} })[0]!.message, /少匯出 indicators\.macd/);
  assert.match(checkEntryExports(manifest, 'server', {})[0]!.message, /少匯出 indicators\.macd/);
  assert.match(checkEntryExports(manifest, 'server', { indicators: { macd: fn, kd: fn } })[0]!.message, /多匯出 indicators\.kd/);
  assert.match(checkEntryExports(manifest, 'device', { indicators: { macd: fn }, panels: { kline: fn } })[0]!.message, /多匯出 panels\.kline/);
  assert.match(checkEntryExports(manifest, 'server', { indicators: { macd: fn }, adapter: {} })[0]!.message, /多匯出 adapter/);
  const sim = checkManifest(byId('istock.adapter-sim'));
  assert.ok(sim.ok);
  assert.deepEqual(checkEntryExports(sim.manifest, 'server', { adapter: {} }), []);
  assert.match(checkEntryExports(sim.manifest, 'server', {})[0]!.message, /少匯出 adapter/);
  assert.equal(checkEntryExports(sim.manifest, 'server', { adapter: {} })[0], undefined);
  for (const entry of checkEntryExports(manifest, 'server', {})) assert.equal(entry.path, 'entry.server');
});
