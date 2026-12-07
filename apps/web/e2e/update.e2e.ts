// 網頁 App 換新版（apps/web/src/update.ts；升級規劃第 3 題）：伺服器換了新版的網頁 App，開著的 App 出現「有新版本，點一下更新」，
// 點了就是新版的外殼；第一次安裝時不出現。伺服器的網頁 App 資料夾用一份複本，測試裡改它就是換新版。
// 跑法：pnpm build:web && pnpm e2e
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { DESKTOP, DIST, launchBrowser, pairedPage, startServer } from './harness.ts';
import type { E2EServer } from './harness.ts';

let root: string;
let server: E2EServer;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let errors: string[];

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'istock-web-'));
  cpSync(DIST, root, { recursive: true });
  server = await startServer({ instruments: 20, startAt: '10:00', webRoot: root });
  browser = await launchBrowser();
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.dispose();
  rmSync(root, { recursive: true, force: true });
});

const shellCaches = (p: Page) => p.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('shell-')));
const marker = (p: Page) => p.evaluate(() => document.querySelector('meta[name="e2e-release"]')?.getAttribute('content') ?? null);

/** 換新版：sw.js 換一個版本，index.html 加一個標記（只改 index.html 的內容，檔名不變）。 */
function release(name: string): string {
  const sw = join(root, 'sw.js');
  const version = `e2e-${name}`;
  writeFileSync(sw, readFileSync(sw, 'utf8').replace(/const VERSION = "[^"]*";/, `const VERSION = "${version}";`));
  const html = join(root, 'index.html');
  const original = readFileSync(html, 'utf8').replace(/<meta name="e2e-release"[^>]*>/, '');
  writeFileSync(html, original.replace('<head>', `<head><meta name="e2e-release" content="${name}">`));
  return `shell-${version}`;
}

test('第一次安裝：service worker 在打開的頁面上接手，不出現更新的提示', async () => {
  // 第一次打開（配對頁）時還沒有 service worker，裝好後接手的就是這一頁。
  const fresh = await browser.newContext({ ...DESKTOP, baseURL: server.origin });
  try {
    const p = await fresh.newPage();
    await p.goto('/');
    await p.waitForSelector('#pair-code');
    await p.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15_000 });
    await p.waitForTimeout(500);
    assert.equal(await p.locator('.update-banner').count(), 0);
    assert.equal((await shellCaches(p)).length, 1);
  } finally {
    await fresh.close();
  }
  ({ context, page, errors } = await pairedPage(browser, server, DESKTOP));
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15_000 });
  assert.equal(await page.locator('.update-banner').count(), 0);
});

test('伺服器換了新版：切回前景時發現，出現提示；點了重新載入，拿到的是新版的外殼', async () => {
  const shell = release('v2');
  // 從背景切回前景（主畫面 App 多半是這樣回來的，不會重新打開）。
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const banner = page.locator('.update-banner');
  await banner.waitFor({ timeout: 15_000 });
  assert.equal(await banner.textContent(), '有新版本，點一下更新');
  assert.equal(await marker(page), null, '點之前畫面還是舊的');
  await Promise.all([page.waitForEvent('load'), banner.click()]);
  await page.waitForSelector('[data-panel="watchlist"]', { timeout: 15_000 });
  assert.equal(await marker(page), 'v2');
  assert.deepEqual(await shellCaches(page), [shell]);
  assert.equal(await page.locator('.update-banner').count(), 0);
  assert.deepEqual(errors, []);
});
