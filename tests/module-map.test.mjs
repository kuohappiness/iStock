// 模組地圖（tools/module-map.mjs，專案總覽網頁的一節；docs/tasks/project-dashboard.md〈模組地圖〉）的測試。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../tools/project-dashboard/build.mjs';
import { collectModuleMap, formatModuleMap } from '../tools/module-map.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));

const FEATURE_MAP = '# 專案\n\n## 里程碑\n\n| 編號 | 里程碑 | 完成的樣子 | 狀態 | 入口 |\n|---|---|---|---|---|\n| M1 | 一 | 結果 | 進行中 | — |\n\n## 群組\n\n| 功能 | 狀態 | 里程碑 | 進度 | 說明 |\n|---|---|---|---|---|\n| 甲 | 進行中 | M1 | — | |\n';

function put(root, path, value) {
  const file = join(root, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

const manifest = (id, provides, extra = {}) => ({ manifest: 0, id, name: `名稱-${id}`, runsOn: ['device'], provides, ...extra });

function sampleRoot() {
  const root = mkdtempSync(join(tmpdir(), 'module-map-'));
  put(root, 'modules/k/manifest.json', manifest('k', { panels: [{ id: 'k', title: 'K 線' }] }, { requires: [{ type: 'bar' }, { type: 'bar' }, { type: 'trade' }], description: '畫 K 線' }));
  put(root, 'modules/ma/manifest.json', manifest('ma', { indicators: [{ id: 'ma', title: '均線', short: 'MA' }] }, { runsOn: ['device', 'server'] }));
  put(root, 'modules/look/manifest.json', manifest('look', { themes: [{ id: 'd', title: '深', scheme: 'dark' }, { id: 'l', title: '淺', scheme: 'light' }] }));
  put(root, 'modules/odd/manifest.json', manifest('odd', { settings: [] }));
  put(root, 'adapters/feed/manifest.json', manifest('feed', { adapter: { capabilities: [{ name: 'realtime.trade' }, { name: 'history.bar' }, { name: 'history.bar' }, { name: 'future.thing' }] } }, { runsOn: ['server'] }));
  put(root, 'apps/web/package.json', { name: '@x/web', description: '外殼', dependencies: { '@istock/sdk': 'workspace:*', svelte: '1' } });
  put(root, 'apps/server/package.json', { name: '@x/server', dependencies: { '@istock/model': 'workspace:*', '@istock/adapter-feed': 'workspace:*' } });
  put(root, 'apps/cli/package.json', { name: '@x/cli' });
  put(root, 'packages/model/package.json', { name: '@x/model' });
  mkdirSync(join(root, 'modules', 'node_modules'));
  return root;
}

test('照說明書分層：畫面、主題、運算、其他、轉接器；apps 分外殼與核心；packages 是共用底層；沒東西的層不列', () => {
  const root = sampleRoot();
  try {
    const { layers, problems } = collectModuleMap(root);
    assert.deepEqual(problems, []);
    const byLayer = Object.fromEntries(layers.map((layer) => [layer.id, layer.items.map((item) => item.path)]));
    assert.deepEqual(byLayer, {
      shell: ['apps/cli', 'apps/web'],
      panel: ['modules/k'],
      theme: ['modules/look'],
      indicator: ['modules/ma'],
      other: ['modules/odd'],
      core: ['apps/server'],
      adapter: ['adapters/feed'],
      base: ['packages/model'],
    });
    const item = (path) => layers.flatMap((layer) => layer.items).find((x) => x.path === path);
    assert.deepEqual(item('modules/k').offers, ['K 線面板']);
    assert.deepEqual(item('modules/k').needs, ['K 棒', '逐筆'], '同一種資料只列一次');
    assert.equal(item('modules/k').description, '畫 K 線');
    assert.deepEqual(item('modules/ma').runsOn, ['裝置', '伺服器']);
    assert.deepEqual(item('modules/look').offers, ['主題：深色、淺色']);
    assert.deepEqual(item('adapters/feed').offers, ['即時逐筆', '歷史 K 棒', 'future.thing'], '不認得的能力照原文');
    assert.deepEqual(item('apps/server').uses, ['adapter-feed', 'model'], '只列 iStock 自己的套件');
    assert.deepEqual(item('apps/web').uses, ['sdk']);
    for (const layer of layers) assert.equal(layer.module, !['shell', 'core', 'base'].includes(layer.id), layer.id);
    assert.match(formatModuleMap({ layers }), /^外殼（裝置上）｜不是模組\n {2}@x\/cli {2}apps\/cli\n/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('讀不到的說明書、缺欄位、adapters/ 底下不是轉接器：報問題，網頁不產生（--check 也擋）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'module-map-bad-'));
  const quiet = { GITHUB_SERVER_URL: '', GITHUB_REPOSITORY: '' };
  const error = console.error;
  console.error = () => {};
  try {
    put(root, 'docs/feature-map.md', FEATURE_MAP);
    assert.equal(await main(['--check'], root, quiet), 0, '沒有任何模組也可以');
    put(root, 'modules/a/manifest.json', '{ 壞掉');
    put(root, 'modules/b/manifest.json', { id: 'b' });
    mkdirSync(join(root, 'modules', 'c'));
    put(root, 'adapters/d/manifest.json', manifest('d', { panels: [] }));
    assert.deepEqual(collectModuleMap(root).problems, [
      'modules/a/manifest.json: 不是有效的 JSON',
      'modules/b/manifest.json: 少了 id、name 或 runsOn',
      'modules/c: 沒有 manifest.json',
      'adapters/d/manifest.json: adapters/ 底下的要有 provides.adapter',
    ]);
    assert.equal(await main(['--check'], root, quiet), 1);
    assert.equal(await main(['--out', 'site'], root, quiet), 1);
  } finally {
    console.error = error;
    rmSync(root, { recursive: true, force: true });
  }
});

test('產生的網頁有模組地圖，每個模組都在上面', async () => {
  const root = sampleRoot();
  const log = console.log;
  console.log = () => {};
  try {
    put(root, 'docs/feature-map.md', FEATURE_MAP);
    assert.equal(await main(['--out', 'site'], root, { GITHUB_SERVER_URL: '', GITHUB_REPOSITORY: '' }), 0);
    const html = readFileSync(join(root, 'site', 'index.html'), 'utf8');
    assert.match(html, /<h2>模組地圖<\/h2>\n<p class="meta">每次合併時從各模組的說明書自動產生，共 5 個模組。/);
    for (const name of ['名稱-k', '名稱-ma', '名稱-look', '名稱-odd', '名稱-feed', '@x/web', '@x/server', '@x/model']) assert.ok(html.includes(`<div class="tile-name">${name}</div>`), name);
    assert.equal(html.match(/class="card layer not-module"/g).length, 3, '外殼、核心、共用底層畫虛線框');
  } finally {
    console.log = log;
    rmSync(root, { recursive: true, force: true });
  }
});

test('repo 的模組地圖：讀得到，modules/、adapters/ 每個都在上面一次，外殼與核心不算模組', () => {
  const { layers, problems } = collectModuleMap(REPO);
  assert.deepEqual(problems, []);
  const paths = layers.flatMap((layer) => layer.items.map((item) => item.path));
  const dirs = ['modules', 'adapters'].flatMap((group) => readdirSync(join(REPO, group)).filter((name) => name !== 'node_modules' && !name.startsWith('.') && statSync(join(REPO, group, name)).isDirectory()).map((name) => `${group}/${name}`));
  assert.ok(dirs.length > 0);
  for (const dir of dirs) assert.equal(paths.filter((path) => path === dir).length, 1, dir);
  const layerOf = (path) => layers.find((layer) => layer.items.some((item) => item.path === path));
  assert.equal(layerOf('apps/web').id, 'shell');
  assert.equal(layerOf('apps/server').id, 'core');
  for (const path of ['apps/web', 'apps/server', 'packages/model', 'packages/sdk']) {
    assert.equal(layerOf(path).module, false, path);
    assert.ok(layerOf(path).items.find((item) => item.path === path).description, `${path} 的 package.json 要有 description，地圖上才看得懂`);
  }
});
