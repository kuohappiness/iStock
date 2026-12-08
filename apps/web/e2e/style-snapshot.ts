// 第一批第 2 段（docs/tasks/first-release-batch1.md）的 B1-2-2 與設計提案的截圖。不是測試：寫出一份 JSON（與截圖），比對另外做。
// 用法：pnpm build:web && node apps/web/e2e/style-snapshot.ts --out <檔.json> [--shots <資料夾>] [--theme dark|light]
//       node apps/web/e2e/style-snapshot.ts --compare <之前.json> <之後.json>   逐項比，印出不同的；有不同就 exit 1
// - 模擬行情固定的畫面，三種版面（電腦、iPad、iPhone）：配對頁、看盤（K 線圖的「更多」打開）、設定、關於。
//   每個畫面元素記下算出來的樣式（顏色、字型、字級、間距、圓角、動畫時間），元素用在畫面裡的位置（標籤與第幾個）當名字；
//   K 線圖交給圖表的顏色讀 .kl-chart 的 data-colors（第 2 段起才有；舊版沒有時記 null）。
// - 換變數前、後各跑一次，兩份 JSON 逐項比（B1-2-2）；不比像素（canvas 與字型的算繪會時好時壞）。
// - --shots 給了就每個版面截一張看盤的畫面（設計提案用；截圖只放專案的檔案夾，不進 repo）。--theme 給了就先在設定頁〈外觀〉固定深色或淺色（第 5 段起；第 2 段時是選三套提案之一）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { devices } from 'playwright';
import type { BrowserContextOptions, Page } from 'playwright';
import { addToWatchlist, DESKTOP, launchBrowser, pairedPage, startServer, symbols } from './harness.ts';

const { values, positionals } = parseArgs({ options: { out: { type: 'string' }, shots: { type: 'string' }, theme: { type: 'string' }, compare: { type: 'boolean' } }, allowPositionals: true });

type Snapshot = Record<string, Record<string, Record<string, string>> | (string | null)[]>;
/** 兩份逐項比：同一個位置、class 一樣的元素，每一項樣式都要一樣（class 不一樣的是價格跳動造成的漲跌狀態不同，不比，只計數）。 */
function compare(before: Snapshot, after: Snapshot): number {
  let same = 0, different = 0, missing = 0, skipped = 0;
  for (const screen of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[screen], b = after[screen];
    if (screen.endsWith('/chart-colors')) { console.log(screen, JSON.stringify(a), '→', JSON.stringify(b)); continue; }
    if (!a || !b || Array.isArray(a) || Array.isArray(b)) { missing++; console.log('只有一邊有這個畫面：', screen); continue; }
    for (const el of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const x = a[el], y = b[el];
      if (!x || !y) { missing++; console.log('只有一邊有：', screen, el); continue; }
      if (x.class !== y.class) { skipped++; continue; }
      for (const p of Object.keys(x)) {
        if (x[p] === y[p]) same++;
        else { different++; console.log('不同：', screen, el, x.class, p, x[p], '→', y[p]); }
      }
    }
  }
  console.log(`一樣 ${same} 項、不同 ${different} 項、只有一邊有 ${missing} 個、漲跌狀態不同沒比 ${skipped} 個元素`);
  return different + missing;
}

if (values.compare) {
  const [a, b] = positionals.map((f) => JSON.parse(readFileSync(f, 'utf8')) as Snapshot);
  if (!a || !b) throw new Error('--compare 要兩個檔');
  process.exit(compare(a, b) ? 1 : 0);
}
if (!values.out) throw new Error('要給 --out <檔.json>');

const LAYOUTS: Record<string, BrowserContextOptions> = {
  desktop: DESKTOP,
  ipad: { ...devices['iPad Pro 11 landscape'] },
  iphone: { ...devices['iPhone 13'] },
};

const PROPS = [
  'color', 'background-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-width', 'border-bottom-width', 'outline-color', 'box-shadow', 'opacity',
  'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant-numeric', 'line-height', 'letter-spacing',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'row-gap', 'column-gap', 'border-top-left-radius', 'border-bottom-right-radius', 'animation-name', 'animation-duration', 'color-scheme',
];

/** 畫面上每個元素算出來的樣式。名字是從 body 往下的「標籤[第幾個]」，不用 class（漲跌的 class 會跟著價格變）。 */
async function dump(page: Page): Promise<Record<string, Record<string, string>>> {
  return page.evaluate((props) => {
    const out: Record<string, Record<string, string>> = {};
    const name = (el: Element): string => {
      const parts: string[] = [];
      for (let e: Element | null = el; e && e !== document.documentElement; e = e.parentElement) {
        const parent: Element | null = e.parentElement;
        const index = parent ? Array.prototype.indexOf.call(parent.children, e) : 0;
        parts.unshift(`${e.tagName.toLowerCase()}[${index}]`);
      }
      return parts.join('>');
    };
    for (const el of [document.documentElement, ...document.body.querySelectorAll('*')]) {
      // 白畫面保護的那塊（第 2 段才有，平常藏著）不比。
      if (el.closest('canvas, svg, script, style, #boot-error')) continue;
      const cs = getComputedStyle(el);
      const row: Record<string, string> = { class: el.getAttribute('class') ?? '' };
      for (const p of props) row[p] = cs.getPropertyValue(p);
      out[el === document.documentElement ? 'html' : name(el)] = row;
    }
    return out;
  }, PROPS);
}

const chartColors = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.kl-chart')].map((el) => el.dataset.colors ?? null));

async function setTheme(page: Page, mode: string): Promise<void> {
  await page.goto('/#/settings');
  await page.getByTestId('appearance-mode').selectOption(mode);
  await page.goto('/#/');
}

const result: Record<string, unknown> = {};
const server = await startServer({ instruments: 20, startAt: '10:30', history: { ids: symbols(6).map((s) => `SIM:${s}`), from: '2026-09-01', to: '2026-11-30', minuteDays: 5 } });
const browser = await launchBrowser();
try {
  for (const [layout, options] of Object.entries(LAYOUTS)) {
    // 配對頁：還沒配對的新分頁。
    const fresh = await browser.newContext({ ...options, baseURL: server.origin });
    const pairPage = await fresh.newPage();
    await pairPage.goto('/');
    await pairPage.waitForSelector('#pair-code');
    result[`${layout}/pair`] = await dump(pairPage);
    await fresh.close();

    const { context, page } = await pairedPage(browser, server, options);
    if (values.theme) await setTheme(page, values.theme);
    if (layout === 'desktop') await addToWatchlist(page, symbols(12));
    await server.pause();
    const phone = layout === 'iphone';
    if (!phone) {
      await page.locator('[data-panel="watchlist"][data-link="A"] tr[data-instrument="SIM:A002"]').click();
      await page.waitForFunction(() => /SIM:A002 .*，\d+ 根$/.test(document.querySelector('[data-panel="kline"][data-link="A"] .kl-chart')?.getAttribute('aria-label') ?? ''), null, { timeout: 15_000 });
    }
    await page.waitForTimeout(1500); // 閃色的動畫跑完
    if (values.shots) {
      mkdirSync(values.shots, { recursive: true });
      await page.screenshot({ path: join(values.shots, `${layout}-board.png`) });
      if (phone) {
        await page.locator('.phone-watchlist tr[data-instrument="SIM:A002"]').tap();
        await page.waitForFunction(() => /SIM:A002 .*，\d+ 根$/.test(document.querySelector('.phone-kline .kl-chart')?.getAttribute('aria-label') ?? ''), null, { timeout: 15_000 });
        await page.waitForTimeout(800);
        await page.screenshot({ path: join(values.shots, `${layout}-stock.png`) });
      }
    }
    result[`${layout}/chart-colors`] = await chartColors(page);
    if (!phone) await page.locator('[data-panel="kline"][data-link="A"] .kl-more-toggle').click();
    result[`${layout}/board`] = await dump(page);
    for (const route of ['settings', 'about']) {
      await page.goto(`/#/${route}`);
      await page.waitForTimeout(300);
      result[`${layout}/${route}`] = await dump(page);
    }
    await context.close();
    await server.resume();
  }
} finally {
  await browser.close();
  await server.dispose();
}
writeFileSync(values.out, JSON.stringify(result, null, 1));
console.error(`寫好 ${values.out}`);
