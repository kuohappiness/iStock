// 畫線第 2 段第 6 點：裝置上的線真的存進瀏覽器的 IndexedDB（modules/drawing/src/store/idb.ts）。
// 離線時畫兩條、刪一條，重新載入頁面（像 iOS 把 App 清出記憶體再打開）之後線與排隊的指令都還在；
// 資料庫的名稱由主程式給（開頭是 istock-cache-），主程式撤銷、過期時刪快取會一起刪掉。
// 不用整個 App：起一個只給這兩個檔的小伺服器（型別拿掉、不打包），在 Chromium 裡跑。代號、文字都是自編的。
// 跑法：node --test apps/web/e2e/drawing-store.e2e.ts（不用先 build）
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright';
import { launchBrowser } from './harness.ts';

const STORE_DIR = fileURLToPath(new URL('../../../modules/drawing/src/store/', import.meta.url));
const files: Record<string, string> = {
  '/store.ts': stripTypeScriptTypes(readFileSync(`${STORE_DIR}store.ts`, 'utf8')),
  '/idb.ts': stripTypeScriptTypes(readFileSync(`${STORE_DIR}idb.ts`, 'utf8')),
  '/': `<!doctype html><meta charset="utf-8"><script type="module">
    import * as store from '/store.ts';
    import * as idb from '/idb.ts';
    window.drawing = { ...store, ...idb };
  </script>`,
};

let http: Server;
let origin: string;
let browser: Browser;
let page: Page;

before(async () => {
  http = createServer((req, res) => {
    const body = files[req.url ?? ''];
    if (body === undefined) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' }).end(body);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  browser = await launchBrowser();
  page = await (await browser.newContext()).newPage();
});
after(async () => {
  await browser?.close();
  await new Promise((resolve) => http?.close(resolve));
});

const ready = async () => {
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => 'drawing' in window);
};

test('離線畫兩條、刪一條：重新載入頁面後線與排隊的指令都在；刪 istock-cache- 開頭的資料庫就一起清掉', { timeout: 60_000 }, async () => {
  await ready();
  const before = await page.evaluate(async () => {
    const { DrawingStore, openDrawingDatabase } = (window as unknown as { drawing: typeof import('../../../modules/drawing/src/store/index.ts') }).drawing;
    const db = await openDrawingDatabase('istock-cache-drawings-dev-e2e-0001');
    const offline = { send: () => false, fetchAll: () => Promise.reject(new Error('離線')), fetchDeleted: () => Promise.reject(new Error('離線')) };
    const store = await DrawingStore.open({ transport: offline, persistence: db });
    const T0 = Date.UTC(2026, 2, 2, 2) * 1000;
    const line = (id: string, text: string) => ({
      type: 'annotation', v: 0, id, instrument: 'SIM:9101', kind: 'hline', basis: 'raw', points: [{ t: T0, p: 10000 }],
      style: { color: 'c1', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: T0, text,
    }) as never;
    store.create(line('e2e-line-1', '自編第一條'));
    store.create(line('e2e-line-2', '自編第二條'));
    store.remove('e2e-line-1');
    // 等存檔寫完（同一時間只寫一次、最後寫最新的那一份）
    await new Promise((resolve) => setTimeout(resolve, 200));
    db.close();
    return { ids: store.list('SIM:9101').map((d) => d.id), pending: store.pendingCount };
  });
  assert.deepEqual(before, { ids: ['e2e-line-2'], pending: 3 });

  await ready();
  const reopened = await page.evaluate(async () => {
    const { DrawingStore, openDrawingDatabase } = (window as unknown as { drawing: typeof import('../../../modules/drawing/src/store/index.ts') }).drawing;
    const db = await openDrawingDatabase('istock-cache-drawings-dev-e2e-0001');
    const sent: string[] = [];
    const online = { send: (m: { command: { op: string } }) => { sent.push(m.command.op); return true; }, fetchAll: () => Promise.reject(new Error('還沒回')), fetchDeleted: () => Promise.reject(new Error('還沒回')) };
    const store = await DrawingStore.open({ transport: online as never, persistence: db });
    const result = { ids: store.list('SIM:9101').map((d) => [d.id, d.text]), pending: store.pendingCount, sent };
    await store.connected();
    db.close();
    const names = (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith('istock-cache-'));
    return { ...result, names };
  });
  assert.deepEqual(reopened, {
    ids: [['e2e-line-2', '自編第二條']], pending: 3, sent: ['create', 'create', 'delete'], names: ['istock-cache-drawings-dev-e2e-0001'],
  });

  // 主程式刪快取的做法（apps/web/src/data/idb.ts 的 deleteAllCaches：列出 istock-cache- 開頭的全部刪掉）
  const left = await page.evaluate(async () => {
    for (const d of await indexedDB.databases()) {
      if (!d.name?.startsWith('istock-cache-')) continue;
      await new Promise((resolve, reject) => { const r = indexedDB.deleteDatabase(d.name!); r.onsuccess = resolve; r.onerror = reject; });
    }
    const { DrawingStore, openDrawingDatabase } = (window as unknown as { drawing: typeof import('../../../modules/drawing/src/store/index.ts') }).drawing;
    const db = await openDrawingDatabase('istock-cache-drawings-dev-e2e-0001');
    const store = await DrawingStore.open({ transport: { send: () => false, fetchAll: () => Promise.reject(new Error('離線')), fetchDeleted: () => Promise.reject(new Error('離線')) }, persistence: db });
    db.close();
    return { ids: store.list('SIM:9101').length, pending: store.pendingCount };
  });
  assert.deepEqual(left, { ids: 0, pending: 0 });
});
