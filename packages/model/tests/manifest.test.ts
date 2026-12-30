// 1-4 說明書（docs/tasks/skeleton.md 第 1 段、docs/plans/core-formats.md 第 3、4 節）。
// 四個例子直接從草案的文件裡讀：草案改了，這裡跟著檢查。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkEntryExports, checkManifest, marketClashes } from '@istock/model/manifest';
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

test('整頁（交易分析第 4 段）：載入時機對得上、裝置至少一種、只跑在裝置上；進入點要匯出 pages，而且是函式', () => {
  const withPage = (m: any) => { m.provides.pages = [{ id: 'my-page', title: '整頁', devices: ['desktop'], hidden: true }]; m.activation.push('page:my-page'); };
  const ok = byId('istock.kline-chart');
  withPage(ok);
  const result = checkManifest(ok);
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.errors));
  rejects('istock.kline-chart', (m) => { withPage(m); m.activation.pop(); }, 'provides.pages.0.id', /page:my-page/);
  rejects('istock.kline-chart', (m) => { withPage(m); m.activation.push('page:other'); }, 'activation.2', /沒有 other/);
  rejects('istock.kline-chart', (m) => { withPage(m); m.provides.pages[0].devices = []; }, 'provides.pages.0.devices');
  rejects('istock.kline-chart', (m) => { withPage(m); m.provides.pages.push(m.provides.pages[0]); }, 'provides.pages.1.id', /重複/);
  rejects('istock.indicator-macd', (m) => { m.runsOn = ['server']; delete m.entry.device; withPage(m); }, 'runsOn', /整頁/);
  const manifest = (result as { manifest: Manifest }).manifest;
  const fn = () => undefined;
  const rest = { panels: { kline: fn }, commands: { 'next-interval': fn } };
  assert.match(checkEntryExports(manifest, 'device', rest)[0]!.message, /少匯出 pages\.my-page/);
  assert.match(checkEntryExports(manifest, 'device', { ...rest, pages: { 'my-page': {} } })[0]!.message, /要是函式/);
  assert.deepEqual(checkEntryExports(manifest, 'device', { ...rest, pages: { 'my-page': fn } }), []);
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

/** 期貨那種有夜盤的市場規則（虛構），拿來一次改壞一個地方。 */
const night = () => ({
  id: 'night', title: '假的夜盤市場', venues: ['NITE'], timeZone: 'Asia/Taipei', utcOffset: '+08:00', currency: 'TWD',
  sessions: [
    { id: 'night', on: 'previous', open: '15:00', close: '29:00', lateUntil: '29:15' },
    { id: 'day', open: '08:45', close: '13:45', lateUntil: '14:00', preopen: '08:00', openingAuction: '08:30', closingAuction: '13:40' },
  ],
  holidays: { years: [2026], closed: [{ day: '2026-12-25', name: '虛構的休市日' }], exceptions: [{ day: '2026-12-28', sessions: [{ id: 'day', close: '12:00', lateUntil: '12:15', closingAuction: '11:55' }] }] },
  kinds: { future: { lotSize: 1, tickRule: 'nite-point', multiplier: 200, corporateActions: false } },
  tickRules: [{ name: 'nite-point', decimals: 0, bands: [{ from: 0, tick: 1 }, { from: 100, tick: 5 }] }],
});
const marketModule = (...markets: unknown[]) => ({ manifest: 0, id: 'istock.market-test', name: '測試', version: '0.1.0', core: '>=0 <1', runsOn: ['device', 'server'], activation: ['startup'], provides: { markets }, entry: {} });

test('市場規則（草案 4.1）：內建的、文件裡的例子與有夜盤的都通過，不用進入點', () => {
  for (const name of ['market-tw', 'market-taifex', 'market-us']) {
    const result = checkManifest(JSON.parse(readFileSync(new URL(`../../../modules/${name}/manifest.json`, import.meta.url), 'utf8')));
    assert.ok(result.ok, `${name}：${JSON.stringify(!result.ok && result.errors)}`);
  }
  const result = checkManifest(marketModule(night()));
  assert.ok(result.ok, JSON.stringify(!result.ok && result.errors));
  // 星期一的夜盤是星期五開的、週六早上才收，隔著週末不會疊到星期一提早的開盤前。
  const monday = night();
  monday.holidays.exceptions = [{ day: '2026-12-07', sessions: [{ id: 'night', close: '32:15', lateUntil: '32:30' }, { id: 'day' }] }] as never;
  const allowed = checkManifest(marketModule(monday));
  assert.ok(allowed.ok, JSON.stringify(!allowed.ok && allowed.errors));
  // 夜盤開在前一個日曆日的：星期一的從星期日晚上開始，同樣的時刻就疊到星期一提早的開盤前。
  const sunday = night();
  sunday.sessions[0]!.on = 'dayBefore';
  assert.ok(checkManifest(marketModule(sunday)).ok);
  sunday.holidays.exceptions = monday.holidays.exceptions;
  assert.equal(checkManifest(marketModule(sunday)).ok, false);
  const example = [...draft.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]!)).find((j) => j.id === 'tw');
  const documented = checkManifest(marketModule({ ...example, kinds: { index: example.kinds.index } }));
  assert.ok(documented.ok, JSON.stringify(!documented.ok && documented.errors));
});

test('市場規則：寫錯的都擋下，訊息指出是哪個欄位', () => {
  const cases: [string, (m: any) => void, string, RegExp][] = [
    ['時刻的寫法', (m) => { m.sessions[1].open = '8:45'; }, 'sessions.1.open', /HH:MM/],
    ['沒有 24 小時以上又開在 24 點之後', (m) => { m.sessions[0].open = '25:00'; }, 'sessions', /open 要是開盤那一天的時刻/],
    ['收盤早於開盤', (m) => { m.sessions[1].close = '08:00'; }, 'sessions', /close 要在 open 之後/],
    ['lateUntil 早於收盤', (m) => { m.sessions[1].lateUntil = '13:00'; }, 'sessions', /lateUntil 不能早於 close/],
    ['一段超過一天', (m) => { m.sessions[0].close = '39:30'; m.sessions[0].lateUntil = '39:30'; }, 'sessions', /不能超過一天/],
    ['開盤前試撮在開盤之後', (m) => { m.sessions[1].openingAuction = '08:50'; }, 'sessions', /要照先後/],
    ['開盤前晚於試撮', (m) => { m.sessions[1].preopen = '08:40'; }, 'sessions', /要照先後/],
    ['收盤前試撮不在盤中', (m) => { m.sessions[1].closingAuction = '13:45'; }, 'sessions', /closingAuction 要在/],
    ['兩段重疊（算到 lateUntil）', (m) => { m.sessions[0].close = '32:30'; m.sessions[0].lateUntil = '32:50'; m.sessions[1].preopen = '08:40'; m.sessions[1].openingAuction = '08:41'; }, 'sessions', /不重疊/],
    ['下一段的開盤前疊到上一段', (m) => { m.sessions[1].preopen = '05:00'; }, 'sessions', /不重疊/],
    ['固定的時差一年只有一個月不對', (m) => { m.timeZone = 'Africa/Casablanca'; m.utcOffset = '+01:00'; }, 'utcOffset', /時差不同/],
    ['固定的時差只在例外那一年不對', (m) => { m.timeZone = 'America/Asuncion'; m.utcOffset = '-03:00'; m.holidays = { years: [], closed: [], exceptions: [{ day: '2024-07-01', sessions: [{ id: 'day' }] }] }; }, 'utcOffset', /時差不同/],
    ['例外那天的兩段重疊，前一個交易日就是昨天', (m) => { m.holidays.exceptions[0] = { day: '2026-12-02', sessions: [{ id: 'night', close: '32:15', lateUntil: '32:30' }, { id: 'day' }] }; }, 'holidays.exceptions.0.sessions', /重疊/],
    ['休市三個月以後的夜盤提早，疊到休市前那天延後的日盤', (m) => {
      m.holidays.closed = Array.from({ length: 90 }, (_, i) => new Date(Date.UTC(2026, 0, 6 + i))).filter((d) => ![0, 6].includes(d.getUTCDay())).map((d) => ({ day: d.toISOString().slice(0, 10), name: '虛構的休市日' }));
      m.holidays.exceptions = [{ day: '2026-01-05', sessions: [{ id: 'day', lateUntil: '14:30' }] }, { day: '2026-04-06', sessions: [{ id: 'night', open: '14:05' }, { id: 'day' }] }];
    }, 'holidays.exceptions.0.sessions', /不重疊/],
    ['例外那天的夜盤提早，疊到前一天的日盤', (m) => { m.holidays.exceptions[0] = { day: '2026-12-02', sessions: [{ id: 'night', open: '13:00' }, { id: 'day' }] }; }, 'holidays.exceptions.0.sessions', /前一個、下一個交易日/],
    ['例外那天的日盤延後，疊到當晚的夜盤', (m) => { m.holidays.exceptions[0] = { day: '2026-12-02', sessions: [{ id: 'night' }, { id: 'day', lateUntil: '15:10' }] }; }, 'holidays.exceptions.0.sessions', /前一個、下一個交易日/],
    ['升降單位的分界不在前一段的價位上', (m) => { m.tickRules[0].bands = [{ from: 0, tick: 3 }, { from: 10, tick: 5 }]; }, 'tickRules.0.bands', /倍數/],
    ['升降單位的分界不在自己那一段的價位上', (m) => { m.tickRules[0].bands = [{ from: 0, tick: 1 }, { from: 10, tick: 3 }]; }, 'tickRules.0.bands', /倍數/],
    ['段的順序顛倒', (m) => { m.sessions.reverse(); }, 'sessions', /最後一段要在交易日當天/],
    ['最後一段收盤晚於下一天的開盤', (m) => { m.sessions[1].lateUntil = '15:30'; }, 'sessions', /才能換到下一個交易日/],
    ['段的 id 重複', (m) => { m.sessions[0].id = 'day'; }, 'sessions', /id 重複：day/],
    ['不認得的時區', (m) => { m.timeZone = 'Asia/Nowhere'; }, 'timeZone', /不認得的時區/],
    ['盤外的標記不是真假', (m) => { m.sessions[1].extended = 'yes'; }, 'sessions.1.extended', /./],
    ['offTick 不是真假', (m) => { m.tickRules[0].offTick = 'yes'; }, 'tickRules.0.offTick', /./],
    ['不認得的顯示時區', (m) => { m.displayTimeZone = 'Asia/Nowhere'; }, 'displayTimeZone', /不認得的時區/],
    ['開盤日的寫法', (m) => { m.sessions[0].on = 'yesterday'; }, 'sessions.0.on', /./],
    ['每一段都是盤外', (m) => { for (const s of m.sessions) s.extended = true; }, 'sessions', /至少要有一段不是盤外/],
    ['例外那天只剩盤外', (m) => { m.sessions[1].extended = true; m.sessions[1].closingAuction = undefined; m.sessions.push({ id: 'late', open: '14:00', close: '14:30', lateUntil: '14:30' }); m.holidays.exceptions = [{ day: '2026-12-02', sessions: [{ id: 'day' }] }]; }, 'holidays.exceptions.0.sessions', /至少要有一段不是盤外/],
    ['例外不能改盤外的標記', (m) => { m.holidays.exceptions[0].sessions[0].extended = true; }, 'holidays.exceptions.0.sessions', /./],
    ['前一個日曆日的夜盤提早，疊到前一天的日盤', (m) => { m.sessions[0].on = 'dayBefore'; m.holidays.exceptions[0] = { day: '2026-12-02', sessions: [{ id: 'night', open: '13:00' }, { id: 'day' }] }; }, 'holidays.exceptions.0.sessions', /前一個、下一個交易日/],
    ['不認得的清單放法', (m) => { m.listing = 'server'; }, 'listing', /./],
    ['清單留在伺服器卻沒有股票的規則', (m) => { m.listing = 'search'; delete m.kinds.stock; }, 'listing', /要有 stock/],
    ['每秒最多幾次買賣價是 0', (m) => { m.booksPerSecond = 0; }, 'booksPerSecond', /./],
    ['每秒最多幾次買賣價超過 50', (m) => { m.booksPerSecond = 51; }, 'booksPerSecond', /./],
    ['買賣價 0 檔', (m) => { m.bookLevels = 0; }, 'bookLevels', /./],
    ['買賣價超過 5 檔', (m) => { m.bookLevels = 6; }, 'bookLevels', /./],
    ['逐筆是不是全部不是真假', (m) => { m.partialTrades = 1; }, 'partialTrades', /./],
    ['漲跌停不是真假', (m) => { m.kinds.future.priceLimit = 10; }, 'kinds.future.priceLimit', /./],
    ['時差和時區不同', (m) => { m.utcOffset = '+09:00'; }, 'utcOffset', /時差不同/],
    ['有日光節約時間的時區寫固定的時差', (m) => { m.timeZone = 'America/New_York'; m.utcOffset = '-05:00'; }, 'utcOffset', /日光節約時間/],
    ['市場代碼重複', (m) => { m.venues = ['NITE', 'NITE']; }, 'venues', /重複：NITE/],
    ['休市日不存在', (m) => { m.holidays.closed[0].day = '2026-02-30'; }, 'holidays.closed.0.day', /沒有這一天/],
    ['休市日是週末', (m) => { m.holidays.closed[0].day = '2026-12-26'; }, 'holidays.closed.0.day', /是週末/],
    ['休市日的年份沒列', (m) => { m.holidays.closed[0].day = '2027-01-01'; }, 'holidays.closed.0.day', /years 沒有 2027 年/],
    ['休市日重複', (m) => { m.holidays.closed.push(m.holidays.closed[0]); }, 'holidays.closed', /重複：2026-12-25/],
    ['例外的那天休市', (m) => { m.holidays.exceptions[0].day = '2026-12-25'; }, 'holidays.exceptions.0.day', /不是交易日/],
    ['例外指到沒有的段', (m) => { m.holidays.exceptions[0].sessions[0].id = 'noon'; }, 'holidays.exceptions.0.sessions', /sessions 沒有 noon/],
    ['例外只剩前一晚那一段', (m) => { m.holidays.exceptions[0].sessions = [{ id: 'night' }]; }, 'holidays.exceptions.0.sessions', /最後一段要在交易日當天/],
    ['例外改了收盤、忘了改 lateUntil', (m) => { m.holidays.exceptions[0].sessions = [{ id: 'day', close: '14:30' }]; }, 'holidays.exceptions.0.sessions', /lateUntil 不能早於 close/],
    ['例外提早收盤、忘了改收盤前試撮', (m) => { delete m.holidays.exceptions[0].sessions[0].closingAuction; }, 'holidays.exceptions.0.sessions', /closingAuction 要在/],
    ['時差的寫法', (m) => { m.utcOffset = '8'; }, 'utcOffset', /\+08:00/],
    ['升降單位的名稱對不到', (m) => { m.kinds.future.tickRule = 'typo'; }, 'kinds.future.tickRule', /tickRules 沒有 typo/],
    ['升降單位的區間不從 0 開始', (m) => { m.tickRules[0].bands[0].from = 1; }, 'tickRules.0.bands', /由小到大/],
    ['升降單位的區間順序', (m) => { m.tickRules[0].bands[1].from = 0; }, 'tickRules.0.bands', /由小到大/],
    ['不認得的商品種類', (m) => { m.kinds.coin = m.kinds.future; }, 'kinds', /./],
    ['不認得的欄位', (m) => { m.rollover = '15:00'; }, '', /不認得的欄位：rollover/],
  ];
  for (const [what, change, path, message] of cases) {
    const market = night();
    change(market);
    const result = checkManifest(marketModule(market));
    assert.equal(result.ok, false, what);
    if (result.ok) continue;
    const full = ['provides.markets.0', path].filter(Boolean).join('.');
    assert.ok(result.errors.some((e) => e.path.startsWith(full) && message.test(e.message)), `${what}：${JSON.stringify(result.errors)}`);
  }
});

test('市場模組：伺服器與裝置都要用，不和別的東西放在一起；代碼與名稱在所有市場裡不能重複', () => {
  const errors = (m: unknown) => { const r = checkManifest(m); return r.ok ? '' : r.errors.map((e) => `${e.path}：${e.message}`).join('\n'); };
  assert.match(errors({ ...marketModule(night()), runsOn: ['device'] }), /runsOn：市場模組兩邊都要用/);
  assert.match(errors({ ...marketModule(night()), runsOn: ['server'] }), /runsOn：市場模組兩邊都要用/);
  const mixed = marketModule(night()) as any;
  mixed.provides.settings = [{ id: 'x', type: 'boolean', default: true, scope: 'user', title: 'x' }];
  assert.match(errors(mixed), /市場模組只提供 markets/);
  assert.deepEqual(marketClashes([night(), { ...night(), id: 'other', venues: ['OTHER'], tickRules: [] }]), []);
  assert.deepEqual(marketClashes([night(), night()]), ['id 重複：night', '市場代碼重複：NITE', '升降單位的名稱重複：nite-point']);
});

test('AC-3-1 帳務的權限：要 position、balance 就要寫 account.read；拿得到的不能連外、提供的群組要寫 private；群組的面板只能用自己的', () => {
  const position = { type: 'position', v: 0, mode: 'snapshot' };
  for (const type of ['position', 'balance']) rejects('istock.kline-chart', (m) => { m.requires = [{ ...position, type }]; m.permissions = []; }, 'requires.0', /account\.read/);
  // 歷史與快照本來可以連外，帳務一律不行
  rejects('istock.indicator-macd', (m) => { m.permissions = ['network:example.com', 'account.read']; }, 'permissions.0', /account\.read/);
  const withGroup = (m: any, group: object) => { m.requires = [position]; m.permissions = ['account.read']; m.provides.groups = [{ id: 'held', title: '測試', ...group }]; m.activation.push('group:held'); };
  rejects('istock.kline-chart', (m) => withGroup(m, {}), 'provides.groups.0.private', /private/);
  rejects('istock.kline-chart', (m) => withGroup(m, { private: true, panel: 'watchlist' }), 'provides.groups.0.panel', /自己的面板/);
  const ok = byId('istock.kline-chart');
  withGroup(ok, { private: true, panel: ok.provides.panels[0].id });
  assert.deepEqual(checkManifest(ok), { ok: true, manifest: ok });
  // 沒寫的（最近看過）和以前一樣
  const plain = byId('istock.kline-chart');
  plain.provides.groups = [{ id: 'recent', title: '測試' }];
  plain.activation.push('group:recent');
  assert.equal(checkManifest(plain).ok, true);
});
