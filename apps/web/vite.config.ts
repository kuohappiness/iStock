// 網頁 App 的打包（docs/tasks/skeleton.md 5a 第 1 點）。輸出在 apps/web/dist，伺服器用 --web-root 指過去（預設就是這裡）。
// - 伺服器只送 /assets/<一層的檔名>、/icons/<檔名>、/、/sw.js、/manifest.webmanifest（apps/server/src/net/http.ts），
//   所以打包出來的程式都放在 assets/ 底下一層，不分子資料夾。
// - 畫面模組（modules/*）各自打成一個檔，檔名開頭是 mod-<資料夾名稱>，第一次用到才下載（5-12 在網路紀錄裡認得出來）。
// - service worker（sw.js）在打包時產生：預先快取的只有外殼（index.html、主程式與它直接引用的檔、圖示）；
//   模組的檔第一次用到時快取；/api、/ws 一律不經過快取。
// - 圖示放在 repo 根目錄的 assets/icons/（偵測器只准二進位檔放那裡），打包時複製過去。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const ICONS = join(REPO, 'assets/icons');

/**
 * 安裝到主畫面時的底色：讀樣式變數的 --bg（顏色只定在 src/styles/tokens.css，第一批第 2 段）。
 * 只讀第一個 :root（預設的深色）：manifest 不能照系統深淺色分，淺色那段在後面的 @media 裡（第 5 段第二輪審查的小 6）。
 */
function tokenColor(name: string): string {
  const css = readFileSync(join(HERE, 'src/styles/tokens.css'), 'utf8');
  const root = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(root);
  if (!match) throw new Error(`tokens.css 沒有 ${name}`);
  return match[1]!.trim();
}

/**
 * 模組的檔名：modules/<資料夾>/… → mod-<資料夾>；模組裡另外用到才載入的一塊（src/<子資料夾>/index.ts，例如畫線的 core）
 * → mod-<資料夾>-<子資料夾>，網路紀錄裡分得出來（畫線 DR-4-7）。
 */
function moduleName(id: string | null | undefined): string | undefined {
  if (!id) return undefined;
  const rel = relative(join(REPO, 'modules'), id).split(sep);
  if (rel.length <= 1 || rel[0] === '..') return undefined;
  if (rel.length === 4 && rel[1] === 'src' && rel[3] === 'index.ts') return `mod-${rel[0]}-${rel[2]}`;
  return `mod-${rel[0]}`;
}

/**
 * dockview-core 8 只發佈「用 <style> 插進頁面」的樣式（UMD 檔的開頭），CSP 不准插 <style>（style-src 'self'）。
 * 打包時把那段樣式抽出來，當成一般的 CSS 檔（virtual:dockview.css），跟著多面板版面那一塊一起載入。
 */
function dockviewCss(): Plugin {
  const ID = '\0virtual-dockview.css';
  return {
    name: 'istock-dockview-css',
    resolveId: (id) => (id === 'virtual:dockview.css' ? ID : undefined),
    load(id) {
      if (id !== ID) return undefined;
      const file = join(HERE, 'node_modules/dockview-core/dist/dockview-core.js');
      const match = /s\.textContent = ("(?:[^"\\]|\\.)*");/.exec(readFileSync(file, 'utf8'));
      if (!match) throw new Error('dockview-core 的樣式抽不出來（套件的格式變了？）');
      return JSON.parse(match[1]!) as string;
    },
  };
}

function shellPlugin(): Plugin {
  return {
    name: 'istock-shell',
    // 排在最後（post）：index.html 是 Vite 在 generateBundle 才放進打包結果的，版本要算到它的內容。
    generateBundle: { order: 'post', handler(_options, bundle) {
      /** 這裡自己放進去的檔的內容（emitFile 之後不一定馬上看得到）。 */
      const emitted = new Map<string, string | Uint8Array>();
      const emit = (fileName: string, source: string | Uint8Array) => {
        this.emitFile({ type: 'asset', fileName, source });
        emitted.set(fileName, source);
      };
      // 圖示。
      const icons: string[] = [];
      for (const name of readdirSync(ICONS).filter((n) => n.endsWith('.png')).sort()) {
        emit(`icons/${name}`, readFileSync(join(ICONS, name)));
        icons.push(`/icons/${name}`);
      }
      emit('manifest.webmanifest', JSON.stringify({
          name: 'iStock', short_name: 'iStock', start_url: '/', scope: '/', display: 'standalone',
          background_color: tokenColor('--bg'), theme_color: tokenColor('--bg'),
          icons: [
            { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
            { src: '/icons/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        }, null, 2));
      // 外殼：主程式與它靜態引用的檔（不含動態載入的模組）。
      const shell = new Set<string>();
      const walk = (fileName: string) => {
        if (shell.has(fileName)) return;
        const item = bundle[fileName];
        if (!item || item.type !== 'chunk') return;
        shell.add(fileName);
        for (const css of (item as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata?.importedCss ?? []) shell.add(css);
        for (const dep of item.imports) walk(dep);
      };
      for (const item of Object.values(bundle)) if (item.type === 'chunk' && item.isEntry) walk(item.fileName);
      const precache = ['/', '/manifest.webmanifest', ...[...shell].sort().map((f) => `/${f}`), ...icons];
      // 版本照外殼每個檔的內容算（不只檔名）：只改 index.html 或圖示時，版本也要換，裝置才會換新的外殼（backlog 已知的限制 R1-N5）。
      const hash = createHash('sha256');
      for (const path of precache) {
        const fileName = path === '/' ? 'index.html' : path.slice(1);
        const item = bundle[fileName];
        const content = emitted.get(fileName) ?? (item?.type === 'chunk' ? item.code : item?.source);
        if (content === undefined) throw new Error(`外殼的檔不在打包結果裡：${path}`);
        hash.update(path).update('\0').update(content).update('\0');
      }
      const version = hash.digest('hex').slice(0, 16);
      const template = readFileSync(join(HERE, 'src/sw-template.js'), 'utf8');
      this.emitFile({
        type: 'asset', fileName: 'sw.js',
        source: template.replace('/*__VERSION__*/', JSON.stringify(version)).replace('/*__PRECACHE__*/', JSON.stringify(precache)),
      });
    } },
  };
}

/**
 * 這一版的代號，顯示在關於頁：手機上跑的是不是剛更新的那一版，對一下就知道（主畫面 App 的外殼是快取優先，要點「有新版本」才換）。
 * 用 git 的短代號加打包時間（台北）；有沒提交的修改時代號後面加 +；讀不到或不像代號時只有時間。
 * 代號進了主程式，所以每打包一次外殼的版本就不同、裝置會出現一次「有新版本」：這是刻意的，打包了就算新版。
 */
function buildId(): string {
  const time = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', dateStyle: 'short', timeStyle: 'short' }).format(new Date());
  // Linux 主機的 builder 沒有 git，照它要打包的那個提交寫（installer/linux/build.mjs）。
  const given = process.env.ISTOCK_BUILD_COMMIT;
  if (given && /^[0-9a-f]{40}$/.test(given)) return `${given.slice(0, 7)}（${time} 打包）`;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true }).trim();
  try {
    // 這個資料夾自己就是 repo 的最上層（不是放在別的 repo 底下）才用 git 的代號
    if (git('rev-parse', '--show-prefix') !== '') return `${time} 打包`;
    const commit = git('rev-parse', '--short=7', 'HEAD');
    if (!/^[0-9a-f]{7,40}$/.test(commit)) return `${time} 打包`;
    const dirty = git('status', '--porcelain', '--untracked-files=no') !== '';
    return `${commit}${dirty ? '+' : ''}（${time} 打包）`;
  } catch {
    return `${time} 打包`;
  }
}

export default defineConfig({
  root: HERE,
  define: { __ISTOCK_BUILD__: JSON.stringify(buildId()) },
  base: '/',
  publicDir: false,
  plugins: [svelte(), dockviewCss(), shellPlugin()],
  server: { fs: { allow: [REPO] } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    target: 'es2022',
    sourcemap: false,
    modulePreload: { polyfill: false },
    rolldownOptions: {
      output: {
        entryFileNames: 'assets/app-[hash].js',
        chunkFileNames: (chunk) => `assets/${moduleName(chunk.facadeModuleId) ?? chunk.name}-[hash].js`,
        assetFileNames: (asset) => {
          const original = asset.originalFileNames?.[0];
          const mod = original ? moduleName(resolve(HERE, original)) ?? moduleName(resolve(REPO, original)) : undefined;
          return `assets/${mod ?? '[name]'}-[hash][extname]`;
        },
      },
    },
  },
});
