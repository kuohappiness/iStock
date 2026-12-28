// 網頁 App 的端對端測試共用（docs/tasks/skeleton.md 第 5 段的 5-1～5-22）：真的伺服器（apps/server/src/main.ts，另一個程序）、
// 固定種子的模擬行情、Playwright 的 Chromium。伺服器的資料夾是每次自己的暫存資料夾；行情時鐘用管理通道控制（sim.clock）。
// 先跑 pnpm build:web：伺服器送的是 apps/web/dist。
import '../../server/src/markets.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, BrowserContextOptions, Locator, Page } from 'playwright';
import { formatPrice, localToMicros } from '@istock/sdk';
import type { InstrumentId, Micros, Trade } from '@istock/sdk';
import { createMarket, DEFAULT_CONFIG } from '../../../adapters/sim/src/index.ts';
import { connectAdmin } from '../../server/src/admin/client.ts';
import type { AdminClient } from '../../server/src/admin/client.ts';
import { adminKeyFile } from '../../server/src/admin/channel.ts';
import { currentPlatform } from '../../server/src/platform/index.ts';
import { seed } from '../../server/src/sim-seed.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const MAIN = join(REPO, 'apps/server/src/main.ts');
export const DIST = join(REPO, 'apps/web/dist');

export const DAY = '2026-12-01';
export const SEED = DEFAULT_CONFIG.seed;
export const at = (time: string, day = DAY): Micros => {
  const [h, m, s] = time.split(':').map(Number) as [number, number, number];
  return localToMicros('SIM', day, h, m, s ?? 0);
};

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      s.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('拿不到埠'))));
    });
  });
}

export interface ServerOptions {
  instruments?: number;
  startAt?: string;
  day?: string;
  /** 寫歷史 K 線的那幾檔（sim-seed）。 */
  history?: { ids: InstrumentId[]; from: string; to: string; minuteDays?: number; halts?: Record<InstrumentId, string[]> };
  extraArgs?: string[];
  /** 網頁 App 的資料夾（預設 apps/web/dist）；伺服器每個請求都從這裡讀，換掉裡面的檔就是換新版。 */
  webRoot?: string;
  /** 換成別的伺服器程式（apps/server/tests/support/futures-server.ts：多一檔自編的台指期）；沒給是正式的 main.ts。 */
  main?: string;
}

export interface E2EServer {
  dir: string;
  port: number;
  origin: string;
  instruments: number;
  admin(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
  /** 停住行情時鐘，回傳停住的時間。 */
  pause(): Promise<Micros>;
  resume(): Promise<void>;
  /** 關掉伺服器（資料夾留著，restart 可以再開）。 */
  stop(): Promise<void>;
  /** 關掉再開（同一個資料夾與埠）；行情時鐘從 startAt 開始（HH:MM[:SS]）。 */
  restart(startAt: string): Promise<void>;
  output(): string;
  /** 伺服器程序的編號（量測用）。 */
  pid(): number | undefined;
  /** 全部收掉、刪資料夾。 */
  dispose(): Promise<void>;
}

export async function startServer(options: ServerOptions = {}): Promise<E2EServer> {
  if (!existsSync(join(DIST, 'index.html'))) throw new Error('先跑 pnpm build:web');
  const dir = mkdtempSync(join(tmpdir(), 'istock-e2e-'));
  const instruments = options.instruments ?? 100;
  if (options.history) {
    await seed({ dir, ids: options.history.ids, from: options.history.from, to: options.history.to, minuteDays: options.history.minuteDays ?? 10, seed: SEED, instruments, ...(options.history.halts ? { halts: options.history.halts } : {}) });
  }
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let child: ChildProcess | undefined;
  let log = '';
  let client: AdminClient | undefined;
  const args = (startAt: string) => [options.main ?? MAIN, '--data-dir', dir, '--vault', 'memory', '--port', String(port), '--day', options.day ?? DAY,
    '--start-at', startAt, '--instruments', String(instruments), '--web-root', options.webRoot ?? DIST, ...(options.extraArgs ?? [])];

  const launch = async (args: string[]) => {
    const proc = spawn(process.execPath, args, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    child = proc;
    proc.stdout!.on('data', (d: Buffer) => { log += d.toString('utf8'); });
    proc.stderr!.on('data', (d: Buffer) => { log += d.toString('utf8'); });
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`伺服器結束了（${proc.exitCode}）：\n${log}`);
      try {
        const res = await fetch(`${origin}/`);
        if (res.ok) break;
      } catch { /* 還沒好 */ }
      if (Date.now() > deadline) throw new Error(`伺服器 20 秒沒起來：\n${log}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    client = await connectAdmin(currentPlatform().adminEndpoint(dir), Buffer.from(readFileSync(adminKeyFile(dir), 'utf8').trim(), 'hex'));
  };
  const stop = async () => {
    client?.close();
    client = undefined;
    const proc = child;
    child = undefined;
    if (!proc || proc.exitCode !== null) return;
    const exited = new Promise((r) => proc.once('exit', r));
    proc.kill('SIGTERM');
    const timer = setTimeout(() => proc.kill('SIGKILL'), 10_000);
    await exited;
    clearTimeout(timer);
  };
  await launch(args(options.startAt ?? '10:00'));
  const admin = async (cmd: string, args: Record<string, unknown> = {}) => {
    if (!client) throw new Error('伺服器沒有在跑');
    return client.call(cmd, args);
  };
  return {
    dir, port, origin, instruments, admin,
    pause: async () => ((await admin('sim.clock', { action: 'pause' })) as { now: Micros }).now,
    resume: async () => { await admin('sim.clock', { action: 'resume' }); },
    stop,
    restart: async (startAt) => {
      await stop();
      await launch(args(startAt));
    },
    output: () => log,
    pid: () => child?.pid,
    dispose: async () => {
      await stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 模擬行情的逐筆（和伺服器用同一個種子重新產生）：某一檔某一天，ts 在 [from, to] 之間的成交。 */
export function simTrades(instruments: number, id: InstrumentId, from: Micros, to: Micros, day = DAY): Trade[] {
  const market = createMarket({ ...DEFAULT_CONFIG, seed: SEED, instruments, corporateActions: true });
  const inst = market.find(id);
  if (!inst) throw new Error(`沒有這一檔：${id}`);
  const out: Trade[] = [];
  for (const e of market.dayEvents(inst, day, { books: false })) {
    if (e.type !== 'trade') continue;
    if (e.ts > to) break;
    if (e.ts >= from) out.push(e);
  }
  return out;
}

export async function launchBrowser(): Promise<Browser> {
  return chromium.launch();
}

export const DESKTOP: BrowserContextOptions = { viewport: { width: 1400, height: 850 } };

/** 開一個新的瀏覽器環境、配對；回傳停在看盤畫面的頁面。 */
export async function pairedPage(browser: Browser, server: E2EServer, options: BrowserContextOptions = DESKTOP): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ ...options, baseURL: server.origin });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await page.waitForSelector('#pair-code');
  const { code } = (await server.admin('pair')) as { code: string };
  await page.fill('#pair-code', code);
  await page.click('button[type=submit]');
  // 手機的加入輸入框只在編輯時看得到：等它建好就好
  await page.waitForSelector('[data-panel="watchlist"] .wl-add input', { timeout: 15_000, state: 'attached' });
  return { context, page, errors };
}

/** 從自選股的輸入框加幾檔（一次貼進去）。 */
export async function addToWatchlist(page: Page, symbols: string[]): Promise<void> {
  const input = page.locator('[data-panel="watchlist"][data-link="A"] .wl-add input').first();
  // 手機：從群組列的編輯圖示進入編輯，加完按「完成」
  const phone = await page.locator('.tabbar').count() > 0;
  if (phone) await page.locator('.wl-grow-edit').click();
  // 電腦：加入的輸入框只在編輯時出現（電腦版第 3 段）：從「⋯」進入編輯，加完按「完成」
  const wl = page.locator('[data-panel="watchlist"][data-link="A"]').first();
  const desk = !phone && !(await input.isVisible());
  if (desk) await deskEdit(page, wl);
  await input.fill(symbols.join(' '));
  await input.press('Enter');
  const last = symbols.at(-1)!;
  await page.waitForSelector(`[data-panel="watchlist"] tr[data-instrument="SIM:${last}"]`, { timeout: 30_000 });
  if (phone) await page.locator('.wl-grow-done').click();
  if (desk) await wl.locator('.wl-edit').click();
}

/** 電腦版的自選股：從群組那一行的「⋯」進入編輯（電腦版第 3 段）；已經在編輯就不動。離開編輯按 .wl-edit（「完成」）。 */
export async function deskEdit(page: Page, wl: Locator): Promise<void> {
  if (await wl.evaluate((el) => el.classList.contains('editing'))) return;
  await wl.locator('.wl-more').click();
  await page.locator('.wl-prefs:not([hidden]) .wl-prefs-edit').click();
  await wl.locator('.wl-edit').waitFor();
}

/** 電腦版的自選股：在編輯就按「完成」離開。 */
export async function deskDone(wl: Locator): Promise<void> {
  if (await wl.evaluate((el) => el.classList.contains('editing'))) await wl.locator('.wl-edit').click();
}

/** 電腦版的自選股設定（「⋯」）：排列（v、h）或打開、關掉一欄（spark、diff、volume）。 */
export async function deskPref(page: Page, wl: Locator, pick: { arrange: 'v' | 'h' } | { column: 'spark' | 'diff' | 'volume' | 'note' }): Promise<void> {
  await wl.locator('.wl-more').click();
  const menu = page.locator('.wl-prefs:not([hidden])');
  await menu.locator('arrange' in pick ? `[data-arrange="${pick.arrange}"]` : `[data-column="${pick.column}"]`).click();
}

/** 在 K 線面板選一個週期（例如 5m、1d+adj）：工具列上有就直接點，沒有就打開「更多」再點（第一批第 1 段）。 */
export async function chooseMode(kline: Locator, mode: string): Promise<void> {
  const shown = kline.locator(`.kl-bar > button[data-mode="${mode}"]`);
  if (await shown.count()) { await shown.click(); return; }
  const toggle = kline.locator('.kl-more-toggle');
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await kline.locator(`[data-more-mode="${mode}"]`).click();
}

/** 電腦版：點鎖頭打開編輯版面，加一個面板（加在最右邊一欄），再點鎖頭鎖回去（docs/tasks/desktop-layout.md 第 1 段）。
 *  預設版面拿掉了報價面板與群組 B，要用它們的測試先這樣加。 */
export async function addDesktopPanel(page: Page, type: string, link = 'A'): Promise<void> {
  const before = await page.locator(`[data-panel="${type}"][data-link="${link}"]`).count();
  await page.locator('.layout-lock').click();
  await page.selectOption('select[aria-label="新增面板"]', type);
  await page.selectOption('select[aria-label="連動群組"]', link);
  await page.click('.add-panel button:has-text("加入")');
  await page.locator('.layout-lock').click();
  await page.waitForFunction(([sel, n]) => document.querySelectorAll(sel).length > n, [`[data-panel="${type}"][data-link="${link}"]`, before] as const);
}

/**
 * 電腦版：有兩張以上的 K 線時關掉同步（電腦版第 5 段：有兩張時預設同步，週期一起換、範圍一起動）。
 * 測兩張各自的週期與請求（kline-intervals.e2e.ts）用；關掉是整台裝置一份，重新整理後還是關著。
 */
export async function unlinkKlines(page: Page): Promise<void> {
  const on = page.locator('[data-panel="kline"] .kl-link[aria-pressed="true"]').first();
  if (await on.count()) await on.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="kline"] .kl-link[aria-pressed="true"]').length === 0);
}

/**
 * 電腦版：等版面排好再量位置。進出編輯版面時，頂端一行下面那一條在下一個 microtask 才插進去，
 * 版面自己的 ResizeObserver 要到下一個畫面才照新的高度重排（畫出來之前就排好，看不到跳動）；
 * 這中間量到的是舊的位置（橫式時下面那一列低了那一條的高度，電腦版第 3 段 DL-3-3 在 CI 偶發失敗的原因）。
 */
export const afterLayout = (page: Page): Promise<void> => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0))));

/** 電腦版：寫著這個名字的分頁標籤（只比名字，不算旁邊的數字，例如「到價提醒 3」）。 */
export const tabLocator = (page: Page, title: string) =>
  page.locator('.dv-tab').filter({ has: page.locator('.dv-default-tab-content', { hasText: new RegExp(`^${title}$`) }) });

/** 電腦版：點左下那組分頁的標籤（今日走勢、五檔、逐筆、到價提醒）。 */
export async function showTab(page: Page, title: string): Promise<void> {
  await tabLocator(page, title).click();
}

/** 電腦版：左下「到價提醒」標籤旁的數字（還沒看過的提醒數；沒有是空字串）。 */
export async function alertTabCount(page: Page): Promise<string> {
  const badge = tabLocator(page, '到價提醒').locator('.dock-badge');
  return await badge.count() ? (await badge.textContent() ?? '') : '';
}

/** 電腦版：在編輯版面關掉左下那組分頁裡的一塊（點它的標籤、按 ×），再鎖回去。 */
export async function closeTab(page: Page, title: string): Promise<void> {
  await page.locator('.layout-lock').click();
  const tab = tabLocator(page, title);
  await tab.click();
  await tab.locator('.dv-default-tab-action').click();
  await page.locator('.layout-lock').click();
  await tab.waitFor({ state: 'detached' });
}

export const klineLabel = (page: Page, link = 'A') => page.locator(`[data-panel="kline"][data-link="${link}"] .kl-chart`).getAttribute('aria-label');

export const symbols = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `A${String(from + i).padStart(3, '0')}`);

/** 電腦版 K 線：「⋯」裡的「均線設定」打開或收起均線面板（電腦版第 4 段：均線設定收進「⋯」）。 */
export async function toggleLines(kline: Locator): Promise<void> {
  await kline.locator('.kl-dots').click();
  await kline.locator('.kl-lines-toggle').click();
}

/**
 * 在 K 線的右軸點現價標籤上面一點，打開設提醒的視窗，回傳先填好的價位（一定不是現價）。
 * 先停住行情再呼叫，存好才恢復：現價剛好是那個價位的話，伺服器會問「還要設嗎」，按鈕不會變成「完成」。
 */
export async function openAlertAboveLast(page: Page, kline: Locator): Promise<string> {
  const tag = kline.locator('.kl-tag-last');
  const dialog = page.locator('dialog.alert-editor');
  // 換股、換週期後圖會捲到最新，捲的時候價格軸一直重新貼合，標籤跟著上下跳約半秒、中間還會停一下：
  // 太早量位置，點下去時標籤已經跳到別的高度，點到的可能剛好是現價。等它看得到，而且 0.5 秒（至少 10 個畫面）沒動
  await tag.waitFor({ state: 'visible' });
  await tag.evaluate((el) => new Promise<void>((resolve, reject) => {
    const start = performance.now();
    let last = '', since = 0, frames = 0;
    const look = () => {
      const box = el.getBoundingClientRect();
      const now = `${box.x},${box.y},${box.width},${el.textContent}`;
      if (now !== last) { last = now; since = performance.now(); frames = 0; } else frames++;
      if (box.width && frames >= 10 && performance.now() - since >= 500) resolve();
      else if (performance.now() - start > 15_000) reject(new Error(`現價標籤 15 秒都沒停下來（${now}）`));
      else requestAnimationFrame(look);
    };
    look();
  }));
  // 離現價不遠，不會超過漲跌停；一檔比 30 點高時點到的還是現價，就再往上點
  for (let up = 30; up <= 150; up += 30) {
    const box = (await tag.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y - up);
    await dialog.waitFor({ state: 'visible' });
    const value = await dialog.locator('.ae-value').inputValue();
    if (!(await dialog.locator('.ae-now').textContent())?.endsWith(` ${value}`)) return value;
    await dialog.locator('button', { hasText: '取消' }).click();
    await dialog.waitFor({ state: 'hidden' });
  }
  throw new Error(`現價標籤往上 150 點都還是現價（${await tag.textContent()}）`);
}

/** 設提醒的視窗：送出；伺服器回了提示（這台沒開通知）時按「完成」。 */
async function submitAlert(page: Page): Promise<void> {
  const editor = page.locator('dialog.alert-editor');
  await editor.locator('.ae-submit').click();
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog.alert-editor') as HTMLDialogElement;
    return !d.open || d.querySelector('.ae-submit')?.textContent === '完成' || d.querySelector('.ae-submit')?.textContent === '還是要設';
  });
  if (await editor.evaluate((d) => (d as HTMLDialogElement).open) && await editor.locator('.ae-submit').textContent() === '完成') await editor.locator('.ae-submit').click();
}

/** 觸發一則提醒（電腦版；照 alerts.e2e.ts 的做法）：停住行情，用自選股的右鍵設「漲到之後第一筆比現在高的成交」，把時鐘跳過去；等左下「到價提醒」標籤出現數字。 */
export async function triggerAlertOn(page: Page, server: E2EServer, id: InstrumentId): Promise<void> {
  const editor = page.locator('dialog.alert-editor');
  const paused = await server.pause();
  try {
    const counts = (t: { trial?: boolean; session?: string }) => !t.trial && (t.session ?? 'regular') === 'regular';
    let ceiling = Math.max(...simTrades(server.instruments, id, Math.max(at('09:00:00'), paused - 15_000_000), paused).filter(counts).map((t) => t.price));
    const later = simTrades(server.instruments, id, paused + 1, paused + 60 * 60_000_000).filter(counts);
    await page.locator(`[data-panel="watchlist"] tr[data-instrument="${id}"]`).click({ button: 'right' });
    await page.locator('.wl-menu .wl-menu-alert').click();
    await editor.waitFor({ state: 'visible' });
    let next: { ts: number; price: number } | undefined;
    for (let attempt = 0; ; attempt++) {
      next = later.find((t) => t.price > ceiling);
      assert.ok(next, `之後 60 分鐘裡有比 ${ceiling} 高的成交`);
      await editor.locator('.ae-value').fill(formatPrice(next.price, 2));
      await submitAlert(page);
      if (!await editor.evaluate((d) => (d as HTMLDialogElement).open)) break;
      const shown = /現在已經是這個價位（([\d.]+)）/.exec(await editor.locator('.ae-message').textContent() ?? '')?.[1];
      if (!shown || attempt >= 2) assert.fail('設提醒的視窗沒關');
      ceiling = Math.max(ceiling, Math.round(Number(shown) * 100));
    }
    await server.admin('sim.clock', { action: 'jump', ts: next.ts + 1_000_000 });
  } finally {
    await server.resume();
  }
  await page.waitForFunction(() => !!document.querySelector('.dv-tab .dock-badge'), undefined, { timeout: 15_000 });
}

/** 電腦版版面的存檔退回第 2 版的樣子：拿掉分價那一頁（草稿 P10 才有），版本改成 2。 */
export function withoutPriceVolume(raw: string): string {
  interface Node { type: string; data: unknown }
  const saved = JSON.parse(raw) as { v: number; dock: { grid: { root: Node }; panels: Record<string, { contentComponent: string }> } };
  const pv = Object.keys(saved.dock.panels).find((k) => saved.dock.panels[k]!.contentComponent === 'price-volume')!;
  delete saved.dock.panels[pv];
  const walk = (node: Node) => {
    if (node.type === 'leaf') {
      const leaf = node.data as { views: string[]; activeView?: string };
      leaf.views = leaf.views.filter((v) => v !== pv);
      if (leaf.activeView === pv && leaf.views[0]) leaf.activeView = leaf.views[0];
    } else for (const child of node.data as Node[]) walk(child);
  };
  walk(saved.dock.grid.root);
  saved.v = 2;
  return JSON.stringify(saved);
}
