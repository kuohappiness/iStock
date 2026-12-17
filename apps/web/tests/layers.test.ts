// 圖層（畫線第 3 段，src/layout/layers.ts）：主程式照說明書的 provides.layers 把 K 線圖的圖面交給每個提供者；
// 一個載入失敗或建立時丟錯，只少那一層；面板關掉時收掉每一個（也收掉關掉以後才載入好的）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChartSurface, DeviceData, LayerContext, LayerFactory, SettingsAccess } from '@istock/sdk';
import { mountLayers } from '../src/layout/layers.ts';

/** 假的圖面：記下登記與拿掉了哪些層。 */
const added: string[] = [];
const removed: string[] = [];
let draws = 0;
const overlay = { overlay: true };
const surface = {
  layout: 'desktop',
  overlay,
  addLayer: (layer: { name: string }) => { added.push(layer.name); return () => { removed.push(layer.name); }; },
  data: () => 'data', view: () => 'view', requestDraw: () => { draws++; },
} as unknown as ChartSurface;
const data = {} as DeviceData;
const settingsOf = (module: string) => ({ module } as unknown as SettingsAccess);
const deps = { data, settingsFor: settingsOf, layout: 'desktop' as const, key: 'kline-1' };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
/** 印到 console.error 的每一個參數（轉成字串），測試看裡面有沒有錯誤訊息的內容。 */
const printed: string[] = [];
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const original = console.error;
  console.error = (...args: unknown[]) => { printed.push(...args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a)))); };
  try { return await fn(); } finally { console.error = original; }
};

test('每個提供者拿到轉給同一個圖面的那一層、自己模組的設定、版面與面板的名稱；關掉時都收掉', async () => {
  const got: LayerContext[] = [];
  let disposed = 0;
  const factory: LayerFactory = (context) => { got.push(context); return { dispose: () => { disposed++; } }; };
  const host = mountLayers(surface, deps, [{ id: 'drawing', title: '畫線', module: 'istock.drawing' }, { id: 'marks', title: '標記', module: 'istock.marks' }], async () => factory);
  await flush();
  assert.equal(got.length, 2);
  assert.ok(got.every((c) => c.surface.layout === 'desktop' && c.data === data && c.layout === 'desktop' && c.key === 'kline-1'));
  assert.deepEqual(got.map((c) => (c.settings as unknown as { module: string }).module), ['istock.drawing', 'istock.marks']);
  // 圖面的每一樣都轉給真的那一個
  const s = got[0]!.surface;
  assert.equal(s.overlay, overlay);
  assert.equal(s.data() as unknown, 'data');
  assert.equal(s.view() as unknown, 'view');
  s.requestDraw();
  assert.equal(draws, 1);
  const remove = s.addLayer({ name: '建好之後加的' } as never);
  remove();
  assert.deepEqual(removed, ['建好之後加的']);
  removed.length = 0;
  added.length = 0;
  host.dispose();
  host.dispose();
  assert.equal(disposed, 2);
});

test('一個載入失敗、一個建立時丟錯、一個收的時候丟錯：其他的照樣建好、收掉', async () => {
  let built = 0;
  let disposed = 0;
  const host = await quiet(async () => {
    const h = mountLayers(surface, deps, [
      { id: 'a', title: 'A', module: 'm.a' }, { id: 'b', title: 'B', module: 'm.b' }, { id: 'c', title: 'C', module: 'm.c' }, { id: 'd', title: 'D', module: 'm.d' },
    ], async (type) => {
      if (type.id === 'a') throw new Error('下載失敗');
      // 錯誤訊息可能帶線的文字：只記種類（規格 3.2）
      // 建到一半丟錯：已經登記的那一層當場拿掉
      if (type.id === 'b') return (context) => { context.surface.addLayer({ name: 'b 的一層' } as never); throw new TypeError('線的文字：測試一'); };
      if (type.id === 'c') return () => { built++; return { dispose: () => { throw new Error('收不掉的文字'); } }; };
      return () => { built++; return { dispose: () => { disposed++; } }; };
    });
    await flush();
    return h;
  });
  assert.equal(built, 2);
  assert.deepEqual(added, ['b 的一層']);
  assert.deepEqual(removed, ['b 的一層'], '丟錯的提供者登記的層拿掉了');
  await quiet(async () => host.dispose());
  assert.equal(disposed, 1, '前一個收的時候丟錯，後面的照樣收');
  assert.ok(printed.includes('TypeError'), '記了錯誤的種類');
  assert.ok(printed.every((p) => !p.includes('測試一') && !p.includes('文字') && !p.includes('下載失敗')), `log 裡沒有錯誤訊息的內容：${printed.join('｜')}`);
});

test('面板關掉以後才載入好的：不建立', async () => {
  let release: (f: LayerFactory) => void = () => {};
  let built = 0;
  const host = mountLayers(surface, deps, [{ id: 'late', title: '晚到', module: 'm.late' }], () => new Promise((resolve) => { release = resolve; }));
  host.dispose();
  release(() => { built++; return { dispose() {} }; });
  await flush();
  assert.equal(built, 0);
});
