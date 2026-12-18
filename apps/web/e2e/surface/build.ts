// 打包圖面的測試頁（surface/page.ts；畫線第 4 段的 drawing/page.ts 也用）並在 Playwright 裡打開（畫線第 3 段）。不經過伺服器：網址 http://surface.test/ 的請求由 page.route 從打包的資料夾回。
// kline：換成別的 K 線面板的進入點（量測拿改之前的版本比，surface-measure.ts）。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import type { Browser, BrowserContextOptions, Page } from 'playwright';
import type { PageConfig } from './page.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const ORIGIN = 'http://surface.test';
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

export interface SurfaceBuild { dir: string; dispose(): void }

/** root：測試頁的資料夾（預設圖面的 surface/；畫線第 4 段的 drawing/ 用同一套）。 */
export async function buildSurfacePage(options: { kline?: string; root?: string } = {}): Promise<SurfaceBuild> {
  const dir = mkdtempSync(join(tmpdir(), 'istock-surface-'));
  const root = options.root ?? HERE;
  await build({
    root,
    configFile: false,
    logLevel: 'error',
    base: '/',
    server: { fs: { allow: [REPO] } },
    resolve: options.kline ? { alias: [{ find: /^.*\/modules\/kline-chart\/src\/index\.ts$/, replacement: options.kline }] } : {},
    build: { outDir: dir, emptyOutDir: true, target: 'es2022', sourcemap: false, modulePreload: { polyfill: false }, rolldownOptions: { input: join(root, 'index.html') } },
  });
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 開一頁圖面測試頁，等每張圖畫好（有 K 棒）。 */
export async function openSurfacePage(browser: Browser, built: SurfaceBuild, config: PageConfig, context: BrowserContextOptions = {}): Promise<{ page: Page; errors: string[]; logs: string[]; close(): Promise<void> }> {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, ...context });
  const page = await ctx.newPage();
  const errors: string[] = [];
  /** 每一級的 console（debug 也收，等於打開除錯 log）與沒接住的錯誤：查線的文字、代號有沒有寫進去（畫線規格 3.2）。 */
  const logs: string[] = [];
  page.on('pageerror', (e) => { errors.push(e.message); logs.push(e.message); });
  page.on('console', (m) => { logs.push(m.text()); if (m.type() === 'error') errors.push(m.text()); });
  await page.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = path === '/' ? 'index.html' : path.slice(1);
    try {
      await route.fulfill({ body: readFileSync(join(built.dir, file)), contentType: TYPES[extname(file)] ?? 'application/octet-stream' });
    } catch {
      await route.fulfill({ status: 404, body: '' });
    }
  });
  await page.goto(`${ORIGIN}/#${encodeURIComponent(JSON.stringify(config))}`);
  for (const p of config.panels) {
    await page.waitForFunction((key) => Number(document.querySelector(`.surface-panel[data-key="${key}"] .kl-chart`)?.getAttribute('data-bars') ?? 0) > 0, p.key, { timeout: 15_000 });
  }
  // 圖表的第一格畫好
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return { page, errors, logs, close: () => ctx.close() };
}
