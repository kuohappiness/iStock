// 帳務的端對端測試共用：畫面上、裝置的儲存裡找得到哪些字（庫存在 holdings.e2e.ts、交易分析在 trade-analysis.e2e.ts）。
import type { Page } from 'playwright';

export async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`${ms / 1000} 秒內等不到${what}（現在：${JSON.stringify(v)}）`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** 找一個數字或代號：前後還有數字的是別的數字（例如時間），不算。沒有是 -1。 */
export const where = (text: string, x: string) => text.search(new RegExp(`(?<!\\d)${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`));
/** 找到的地方前後寫了什麼（庫存是自編的，印出來沒關係）。 */
export const near = (text: string, x: string) => JSON.stringify(text.slice(Math.max(0, where(text, x) - 80), where(text, x) + 80));
/** 畫面上找得到的每一個字：文字、每一個屬性（無障礙標籤、title、data-*、style）、輸入框的值、分頁的標題、畫在圖上的字。inside 只看那一塊裡面的；shapes 是 false 時不看圖形的座標與長條的長短（手機的圖窄，常常剛好和某個價格一樣）。 */
export const everything = (page: Page, inside?: string, shapes = true): Promise<string> => page.evaluate(({ selector, shapes }) => {
  const place = new Set(['x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'd', 'width', 'height']);
  const out: string[] = [document.title, ...((window as unknown as { __drawn?: Set<string> }).__drawn ?? [])];
  const walk = (root: ParentNode) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT') continue;
      for (const a of el.attributes) if (shapes || !(el instanceof SVGElement && place.has(a.name))) out.push(shapes || a.name !== 'style' ? a.value : a.value.replace(/[\d.]+(%|px)/g, ''));
      for (const n of el.childNodes) if (n.nodeType === 3) out.push(n.nodeValue ?? '');
      if ('value' in el) out.push(String((el as HTMLInputElement).value));
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  if (selector === undefined) walk(document);
  else for (const e of document.querySelectorAll(selector)) walk(e);
  return out.join('\n');
}, { selector: inside, shapes });
/** 這台裝置上存著的每一個字：localStorage、sessionStorage、IndexedDB、快取。 */
export const stored = (p: Page) => p.evaluate(async () => {
  const out: string[] = [];
  for (const [k, v] of Object.entries(localStorage)) out.push(k, v);
  for (const [k, v] of Object.entries(sessionStorage)) out.push(k, v);
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise<IDBDatabase>((ok, no) => { const r = indexedDB.open(name!); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    for (const store of db.objectStoreNames) {
      const s = db.transaction(store).objectStore(store);
      const all = (r: IDBRequest) => new Promise<unknown>((ok) => { r.onsuccess = () => ok(r.result); });
      const [keys, values] = await Promise.all([all(s.getAllKeys()), all(s.getAll())]);
      out.push(store, JSON.stringify(keys), JSON.stringify(values, (_k, v: unknown) => (v instanceof ArrayBuffer ? new TextDecoder('latin1').decode(v) : ArrayBuffer.isView(v) ? new TextDecoder('latin1').decode(v) : v)));
    }
    db.close();
  }
  for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) {
    out.push(request.url);
    if (!/\.(js|css|html|png|svg|ico|woff2?)$|\/$/.test(request.url)) out.push(await (await caches.match(request))!.text());
  }
  return out.join('\n');
});
