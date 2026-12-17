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

test('面板的分頁短名字（電腦版第 2 段）：選填，1～6 個字', () => {
  const ok = byId('istock.kline-chart');
  ok.provides.panels[0].tab = 'K 線';
  assert.equal(checkManifest(ok).ok, true);
  rejects('istock.kline-chart', (m) => { m.provides.panels[0].tab = ''; }, 'provides.panels.0.tab');
  rejects('istock.kline-chart', (m) => { m.provides.panels[0].tab = '這一檔的到價提醒'; }, 'provides.panels.0.tab');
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

test('面板的 hideFor 與頂端一行的位置（大盤指數第 2 段，D-011）：認得的商品種類、至少一種；topBar 是認得的位置', () => {
  const ok = byId('istock.kline-chart');
  ok.provides.panels[0].hideFor = ['index'];
  const result = checkManifest(ok);
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
  rejects('istock.kline-chart', (m) => { m.provides.panels[0].hideFor = ['indices']; }, 'provides.panels.0.hideFor.0');
  rejects('istock.kline-chart', (m) => { m.provides.panels[0].hideFor = []; }, 'provides.panels.0.hideFor');
  const top = byId('istock.kline-chart');
  top.provides.widgets = [{ id: 'top-index', title: '頂端指數', slot: 'topBar' }];
  top.activation.push('widget:top-index');
  const topResult = checkManifest(top);
  assert.equal(topResult.ok, true, JSON.stringify(!topResult.ok && topResult.errors));
});

test('小元件（自選股第 3 段）：位置要認得、載入時機對得上、只跑在裝置上；進入點要匯出 widgets', () => {
  const withStar = (m: any) => { m.provides.widgets = [{ id: 'star', title: '加入自選股', slot: 'instrumentActions' }]; m.activation.push('widget:star'); };
  const ok = byId('istock.kline-chart');
  withStar(ok);
  const result = checkManifest(ok);
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
  rejects('istock.kline-chart', (m) => { withStar(m); m.provides.widgets[0].slot = 'toolbar'; }, 'provides.widgets.0.slot');
  rejects('istock.kline-chart', (m) => { withStar(m); m.activation.push('widget:heart'); }, 'activation.2', /沒有 heart/);
  rejects('istock.kline-chart', (m) => { withStar(m); m.activation.pop(); }, 'provides.widgets.0.id', /widget:star/);
  rejects('istock.indicator-macd', (m) => { m.runsOn = ['server']; delete m.entry.device; m.provides.widgets = [{ id: 'star', title: '加入', slot: 'instrumentActions' }]; m.activation.push('widget:star'); }, 'runsOn', /小元件/);
  const manifest = (result as { manifest: Manifest }).manifest;
  const fn = () => undefined;
  assert.match(checkEntryExports(manifest, 'device', { panels: { kline: fn }, commands: { 'next-interval': fn } })[0]!.message, /少匯出 widgets\.star/);
  assert.deepEqual(checkEntryExports(manifest, 'device', { panels: { kline: fn }, commands: { 'next-interval': fn }, widgets: { star: fn } }), []);
});

test('自動群組（自選股第 5 段）：載入時機對得上、只跑在裝置上；進入點要匯出 groups', () => {
  const withRecent = (m: any) => { m.provides.groups = [{ id: 'recent', title: '最近看過' }]; m.activation.push('group:recent'); };
  const ok = byId('istock.kline-chart');
  withRecent(ok);
  const result = checkManifest(ok);
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
  rejects('istock.kline-chart', (m) => { withRecent(m); m.activation.pop(); }, 'provides.groups.0.id', /group:recent/);
  rejects('istock.kline-chart', (m) => { withRecent(m); m.activation.push('group:held'); }, 'activation.2', /沒有 held/);
  rejects('istock.kline-chart', (m) => { withRecent(m); m.provides.groups[0].items = []; }, 'provides.groups.0');
  rejects('istock.indicator-macd', (m) => { m.runsOn = ['server']; delete m.entry.device; m.provides.groups = [{ id: 'recent', title: '最近看過' }]; m.activation.push('group:recent'); }, 'runsOn', /自動群組/);
  const manifest = (result as { manifest: Manifest }).manifest;
  const fn = () => undefined;
  assert.match(checkEntryExports(manifest, 'device', { panels: { kline: fn }, commands: { 'next-interval': fn } })[0]!.message, /少匯出 groups\.recent/);
  assert.deepEqual(checkEntryExports(manifest, 'device', { panels: { kline: fn }, commands: { 'next-interval': fn }, groups: { recent: fn } }), []);
  assert.match(checkEntryExports(manifest, 'device', { panels: { kline: fn }, commands: { 'next-interval': fn }, groups: { recent: { items: [] } } })[0]!.message, /groups\.recent 要是函式/);
});

test('圖層（畫線第 3 段）：載入時機對得上、只跑在裝置上；進入點要匯出 layers（函式）', () => {
  const withLayer = (m: any) => { m.provides.layers = [{ id: 'drawing', title: '畫線' }]; m.activation.push('layer:drawing'); };
  const ok = byId('istock.kline-chart');
  withLayer(ok);
  const result = checkManifest(ok);
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
  rejects('istock.kline-chart', (m) => { withLayer(m); m.activation.pop(); }, 'provides.layers.0.id', /layer:drawing/);
  rejects('istock.kline-chart', (m) => { withLayer(m); m.activation.push('layer:ruler'); }, 'activation.2', /沒有 ruler/);
  rejects('istock.kline-chart', (m) => { withLayer(m); m.provides.layers.push({ id: 'drawing', title: '又一個' }); }, 'provides.layers.1.id', /重複/);
  rejects('istock.kline-chart', (m) => { withLayer(m); m.provides.layers[0].slot = 'kline'; }, 'provides.layers.0');
  rejects('istock.indicator-macd', (m) => { m.runsOn = ['server']; delete m.entry.device; m.provides.layers = [{ id: 'drawing', title: '畫線' }]; m.activation.push('layer:drawing'); }, 'runsOn', /圖層/);
  const manifest = (result as { manifest: Manifest }).manifest;
  const fn = () => undefined;
  assert.match(checkEntryExports(manifest, 'device', { panels: { kline: fn }, commands: { 'next-interval': fn } })[0]!.message, /少匯出 layers\.drawing/);
  assert.deepEqual(checkEntryExports(manifest, 'device', { panels: { kline: fn }, commands: { 'next-interval': fn }, layers: { drawing: fn } }), []);
  assert.match(checkEntryExports(manifest, 'device', { panels: { kline: fn }, commands: { 'next-interval': fn }, layers: { drawing: {} } })[0]!.message, /layers\.drawing 要是函式/);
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

// 第一批第 5 段：主題由模組提供（provides.themes，B1-5-4 的說明書檢查）。用內建主題模組的說明書改。
const themeModule = () => JSON.parse(readFileSync(new URL('../../../modules/theme-pro/manifest.json', import.meta.url), 'utf8'));
function rejectsTheme(change: (m: any) => void, path: string, message?: RegExp) {
  const manifest = themeModule();
  change(manifest);
  const result = checkManifest(manifest);
  assert.equal(result.ok, false, `應該擋下（${path}）`);
  if (result.ok) return;
  assert.ok(result.errors.some((e) => e.path === path && (!message || message.test(e.message))), `錯誤要指出 ${path}，實際是 ${JSON.stringify(result.errors)}`);
}

test('B1-5-4 主題：內建的通過；只提供主題的模組不用進入點，也不用匯出東西', () => {
  const result = checkManifest(themeModule());
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
  if (result.ok) assert.deepEqual(checkEntryExports(result.manifest, 'device', {}), []);
});

test('B1-5-4 主題：不認得的變數、值的種類不對、少了顏色、帶 ; 或 url( 的值、不在裝置上跑、id 重複，都擋下', () => {
  rejectsTheme((m) => { m.provides.themes[0].tokens['--nope'] = '#fff'; }, 'provides.themes.0.tokens.--nope', /不認得的樣式變數/);
  rejectsTheme((m) => { m.provides.themes[0].tokens['--fs-touch-input'] = '12px'; }, 'provides.themes.0.tokens.--fs-touch-input', /不認得/);
  rejectsTheme((m) => { m.provides.themes[0].tokens['--bg'] = '13px'; }, 'provides.themes.0.tokens.--bg', /值不是顏色/);
  rejectsTheme((m) => { m.provides.themes[0].tokens['--fs-base'] = '#fff'; }, 'provides.themes.0.tokens.--fs-base', /值不是長度/);
  rejectsTheme((m) => { m.provides.themes[0].tokens['--flash-duration'] = '400'; }, 'provides.themes.0.tokens.--flash-duration', /值不是時間/);
  rejectsTheme((m) => { m.provides.themes[1].tokens['--up'] = '#fff; background: url(x)'; }, 'provides.themes.1.tokens.--up', /值不是顏色/);
  rejectsTheme((m) => { m.provides.themes[1].tokens['--font-ui'] = 'x}body{color:red'; }, 'provides.themes.1.tokens.--font-ui', /值不是字型/);
  rejectsTheme((m) => { delete m.provides.themes[0].tokens['--chart-ma']; }, 'provides.themes.0.tokens', /少了 --chart-ma/);
  rejectsTheme((m) => { m.provides.themes[0].scheme = 'dim'; }, 'provides.themes.0.scheme');
  rejectsTheme((m) => { m.runsOn = ['server']; }, 'runsOn', /主題要跑在裝置上/);
  rejectsTheme((m) => { m.provides.themes[1].id = m.provides.themes[0].id; }, 'provides.themes.1.id', /id 重複/);
  rejectsTheme((m) => { m.provides.panels = [{ id: 'x', title: 'x', linkable: false, devices: ['phone'] }]; }, 'entry.device', /entry 要有 device/);
  rejectsTheme((m) => { m.provides.themes[0].tokens['--up'] = 'hsl(0 100% 60%)'; }, 'provides.themes.0.tokens.--up', /值不是顏色/);
  rejectsTheme((m) => { m.provides.themes[0].tokens['--bg'] = 'var(--bg)'; }, 'provides.themes.0.tokens', /繞圈/);
  rejectsTheme((m) => { m.provides.themes[0].tokens['--up'] = 'var(--down)'; m.provides.themes[0].tokens['--down'] = 'var(--up)'; }, 'provides.themes.0.tokens', /繞圈/);
  rejectsTheme((m) => { m.provides.themes = []; }, 'provides.themes', /至少要有一個主題/);
  rejectsTheme((m) => { m.runsOn = ['device', 'server']; }, 'runsOn', /只跑在裝置上/);
});

/** 均線模組自己的說明書（docs/tasks/ma-lines.md 3.2）。 */
const maModule = () => JSON.parse(readFileSync(new URL('../../../modules/indicator-ma/manifest.json', import.meta.url), 'utf8'));
function rejectsMa(change: (m: any) => void, path: string, message?: RegExp) {
  const manifest = maModule();
  change(manifest);
  const result = checkManifest(manifest);
  assert.equal(result.ok, false, `應該擋下（${path}）`);
  if (result.ok) return;
  const hit = result.errors.find((e) => e.path === path && (!message || message.test(e.message)));
  assert.ok(hit, `錯誤要指出 ${path}，實際是 ${JSON.stringify(result.errors)}`);
}

test('MA-2 均線模組的說明書通過，ma 與 ema 都有簡稱與預設', () => {
  const result = checkManifest(maModule());
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
  if (!result.ok) return;
  const byId = Object.fromEntries((result.manifest.provides.indicators ?? []).map((x) => [x.id, x]));
  assert.equal(byId.ma?.short, 'MA');
  assert.equal(byId.ema?.short, 'EMA');
  assert.deepEqual(byId.ma?.defaults, [
    { intervals: ['1d'], lines: [{ period: 5 }, { period: 20 }, { period: 60 }] },
    { intervals: ['*'], lines: [{ period: 20 }] },
  ]);
});

test('MA-2 指標的預設：不認得的週期、沒有這個參數、種類或範圍不對、超過 8 條、簡稱太長，都擋下', () => {
  const at = 'provides.indicators.0.defaults.0';
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].intervals = ['1h']; }, `${at}.intervals.0`, /不認得的週期/);
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].intervals = ['241m']; }, `${at}.intervals.0`, /不認得的週期/);
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].intervals = ['1d', '1d']; }, `${at}.intervals`, /重複/);
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].lines = [{ length: 5 }]; }, `${at}.lines.0.length`, /沒有這個參數/);
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].lines = [{ period: 5.5 }]; }, `${at}.lines.0.period`, /整數/);
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].lines = [{ period: '5' }]; }, `${at}.lines.0.period`, /整數/);
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].lines = [{ period: 401 }]; }, `${at}.lines.0.period`, /1～400/);
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].lines = [{ period: 0 }]; }, `${at}.lines.0.period`, /1～400/);
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].lines = Array.from({ length: 9 }, (_, i) => ({ period: i + 1 })); }, `${at}.lines`);
  rejectsMa((m) => { m.provides.indicators[0].defaults[0].lines = []; }, `${at}.lines`);
  rejectsMa((m) => { m.provides.indicators[0].short = 'MOVINGAVG'; }, 'provides.indicators.0.short');
  rejectsMa((m) => { m.provides.indicators[0].defaults.push({ intervals: ['5m', '1d'], lines: [{ period: 10 }] }); }, 'provides.indicators.0.defaults.2.intervals', /1d 在前面的預設已經寫過/);
});

test('MA-2 暖機的算式：只能用數字參數與加減乘除，打錯字擋下（不然會變成不暖機）', () => {
  rejectsMa((m) => { m.provides.indicators[1].warmup = 'perod * 5'; }, 'provides.indicators.1.warmup', /不是數字參數：perod/);
  for (const bad of ['period / 0', 'period ^ 2', 'period *', '(period', '5period', '-1 + period', '.5 * period']) {
    rejectsMa((m) => { m.provides.indicators[1].warmup = bad; }, 'provides.indicators.1.warmup', /算式寫不懂/);
  }
  const manifest = maModule();
  manifest.provides.indicators[1].warmup = '(period + 1) * 5 / 2';
  const result = checkManifest(manifest);
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
});

test('MA-2 指標的預設：分 K 寫 minute、其他寫 *、自訂的分 K 週期都收', () => {
  const manifest = maModule();
  manifest.provides.indicators[1].defaults = [{ intervals: ['minute', '7m', '240m', '1w', '1mo'], lines: [{ period: 144 }, { period: 169 }] }];
  const result = checkManifest(manifest);
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
});
