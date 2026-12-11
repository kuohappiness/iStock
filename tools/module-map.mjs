// 模組地圖：從 repo 裡的檔自動整理出 iStock 現在有哪些模組、各在哪一層（專案總覽網頁的一節，docs/tasks/project-dashboard.md〈模組地圖〉）。
// 用法：node tools/module-map.mjs    在終端機列出每一層與裡面的模組；說明書讀不到時 exit 1
// 讀的是：modules/*、adapters/* 的 manifest.json（名稱、跑在哪、提供什麼、要什麼資料），packages/*、apps/* 的 package.json
// （名稱、說明、用到哪些 iStock 自己的套件）。不手動維護：新增、拿掉一個模組，下一次合併網頁就跟著變。
// 只用 Node 內建的模組，不驗說明書的完整格式（那是 tools/workspace-check.mjs manifests 的事），只拿畫圖要的欄位。
// tools/project-dashboard/build.mjs 看到旁邊有這支，就在網頁加一節「模組地圖」；這支是 iStock 自己的，搬工具到別的專案時不用帶。
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 由上到下的層。shell 與 core 是外殼與核心，不是模組：拿不掉、也不照說明書載入。 */
export const LAYERS = [
  { id: 'shell', title: '外殼', where: '裝置上', module: false, note: '網頁 App 的骨架：照說明書載入下面的模組，本身不是模組。' },
  { id: 'panel', title: '畫面模組', where: '裝置上', module: true, note: '一個面板一個模組，使用者打開才下載、執行。' },
  { id: 'theme', title: '主題', where: '裝置上', module: true, note: '只有顏色與樣式變數，沒有程式。' },
  { id: 'indicator', title: '運算模組', where: '裝置＋伺服器', module: true, note: '指標的算法，圖表、提醒共用一份。' },
  { id: 'other', title: '其他模組', where: '', module: true, note: '提供的東西不屬於上面幾類。' },
  { id: 'core', title: '核心服務', where: '伺服器', module: false, note: '接上下面的轉接器，把資料送給裝置；本身不是模組。' },
  { id: 'adapter', title: '轉接器', where: '伺服器', module: true, note: '每個資料來源一個，把各家的格式換成標準資料模型。' },
  { id: 'base', title: '共用底層', where: '裝置＋伺服器', module: false, note: '每一層都用的格式與工具，本身不是模組。' },
];

/** apps/ 底下的資料夾各是哪一層；沒列到的新 app 當外殼。 */
const APP_LAYER = { web: 'shell', server: 'core' };

const RUNS_ON = { device: '裝置', server: '伺服器' };
const DATA = { snapshot: '快照', trade: '逐筆', book: '五檔', bar: 'K 棒', instrument: '商品', account: '帳務', corporateAction: '除權息' };
const CAPABILITY = {
  'realtime.trade': '即時逐筆',
  'realtime.book': '即時五檔',
  'snapshot.market': '全市場快照',
  'snapshot.list': '快照',
  'history.bar': '歷史 K 棒',
  'history.corporateAction': '除權息事件',
  'instrument.list': '商品清單',
  'account.read': '帳務查詢',
};

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function subdirs(root, group) {
  const base = join(root, group);
  if (!existsSync(base)) return [];
  return readdirSync(base).sort().filter((name) => !name.startsWith('.') && name !== 'node_modules' && statSync(join(base, name)).isDirectory());
}

const unique = (list) => [...new Set(list)];

/** 一份說明書屬於哪一層、提供哪些東西（給人看的短名稱）。 */
function describeManifest(manifest) {
  const provides = manifest.provides ?? {};
  const panels = (provides.panels ?? []).map((p) => `${p.title}面板`);
  const indicators = (provides.indicators ?? []).map((x) => x.short ?? x.title);
  const themes = (provides.themes ?? []).map((t) => (t.scheme === 'dark' ? '深色' : t.scheme === 'light' ? '淺色' : t.title));
  const capabilities = (provides.adapter?.capabilities ?? []).map((c) => CAPABILITY[c.name] ?? c.name);
  let layer = 'other';
  if (provides.adapter) layer = 'adapter';
  else if (panels.length) layer = 'panel';
  else if (indicators.length) layer = 'indicator';
  else if (themes.length) layer = 'theme';
  const offers = layer === 'adapter' ? unique(capabilities) : [...panels, ...indicators, ...(themes.length ? [`主題：${themes.join('、')}`] : [])];
  return { layer, offers };
}

/**
 * 整理出每一層：{ layers: [{ ...LAYERS 的一項, items: [{ name, id, path, description, runsOn, offers, needs, uses }] }], problems }。
 * 沒有東西的層不列。problems 是讀不到或缺欄位的檔（路徑都是 repo 內的相對寫法）。
 */
export function collectModuleMap(root) {
  const problems = [];
  const items = Object.fromEntries(LAYERS.map((layer) => [layer.id, []]));

  for (const group of ['modules', 'adapters']) {
    for (const name of subdirs(root, group)) {
      const path = `${group}/${name}`;
      const file = join(root, group, name, 'manifest.json');
      if (!existsSync(file)) { problems.push(`${path}: 沒有 manifest.json`); continue; }
      let manifest;
      try { manifest = readJson(file); } catch { problems.push(`${path}/manifest.json: 不是有效的 JSON`); continue; }
      if (typeof manifest?.id !== 'string' || typeof manifest?.name !== 'string' || !Array.isArray(manifest?.runsOn)) {
        problems.push(`${path}/manifest.json: 少了 id、name 或 runsOn`);
        continue;
      }
      const { layer, offers } = describeManifest(manifest);
      if (group === 'adapters' && layer !== 'adapter') { problems.push(`${path}/manifest.json: adapters/ 底下的要有 provides.adapter`); continue; }
      items[layer].push({
        name: manifest.name,
        id: manifest.id,
        path,
        description: typeof manifest.description === 'string' ? manifest.description : '',
        runsOn: manifest.runsOn.map((side) => RUNS_ON[side] ?? String(side)),
        offers,
        needs: unique((manifest.requires ?? []).map((r) => DATA[r.type] ?? String(r.type))),
        uses: [],
      });
    }
  }

  for (const group of ['apps', 'packages']) {
    for (const name of subdirs(root, group)) {
      const path = `${group}/${name}`;
      const file = join(root, group, name, 'package.json');
      if (!existsSync(file)) continue;
      let pkg;
      try { pkg = readJson(file); } catch { problems.push(`${path}/package.json: 不是有效的 JSON`); continue; }
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((dep) => dep.startsWith('@istock/'));
      const layer = group === 'packages' ? 'base' : (APP_LAYER[name] ?? 'shell');
      items[layer].push({
        name: typeof pkg.name === 'string' ? pkg.name : path,
        id: '',
        path,
        description: typeof pkg.description === 'string' ? pkg.description : '',
        runsOn: [],
        offers: [],
        needs: [],
        uses: deps.map((dep) => dep.slice('@istock/'.length)).sort(),
      });
    }
  }

  const layers = LAYERS.map((layer) => ({ ...layer, items: items[layer.id] })).filter((layer) => layer.items.length);
  return { layers, problems };
}

/** 終端機看的文字版。 */
export function formatModuleMap({ layers }) {
  const lines = [];
  for (const layer of layers) {
    lines.push(`${layer.title}${layer.where ? `（${layer.where}）` : ''}${layer.module ? '' : '｜不是模組'}`);
    for (const item of layer.items) {
      const extra = [item.offers.length && `提供 ${item.offers.join('、')}`, item.needs.length && `要 ${item.needs.join('、')}`, item.uses.length && `用到 ${item.uses.join('、')}`].filter(Boolean).join('；');
      lines.push(`  ${item.name}  ${item.path}${extra ? `  ${extra}` : ''}`);
    }
  }
  return lines.join('\n');
}

function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const map = collectModuleMap(root);
  console.log(formatModuleMap(map));
  if (map.problems.length) {
    console.error(map.problems.join('\n'));
    process.exitCode = 1;
  }
}
