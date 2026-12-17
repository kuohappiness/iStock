// 刪快取時連畫線的資料庫一起刪（畫線第 4 段接上 store；backlog 第 2 段 R1-9）：瀏覽器列不出資料庫（沒有 indexedDB.databases()）時也刪得到。
// 裝置 id 是自編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheDatabaseNames, cacheNamesToDelete, drawingDatabaseName } from '../src/data/cache-names.ts';

test('畫線的資料庫名稱：主程式快取的前綴加 drawings-、裝置 id', () => {
  assert.equal(drawingDatabaseName('dev-a'), 'istock-cache-drawings-dev-a');
  assert.deepEqual(cacheDatabaseNames(['dev-a', 'dev-b']), ['istock-cache-dev-a', 'istock-cache-drawings-dev-a', 'istock-cache-dev-b', 'istock-cache-drawings-dev-b']);
});

test('列不出資料庫的瀏覽器：照裝置 id 明寫的名稱刪，畫線的也刪', () => {
  assert.deepEqual(cacheNamesToDelete(undefined, ['dev-a']).sort(), ['istock-cache-dev-a', 'istock-cache-drawings-dev-a']);
});

test('列得出來的：前綴是 istock-cache- 的都刪（含別的裝置留下的），別的不動，不重複', () => {
  const names = cacheNamesToDelete(['istock-cache-old', 'istock-cache-drawings-old', 'istock-cache-dev-a', 'other-app', undefined], ['dev-a']);
  assert.deepEqual(names.sort(), ['istock-cache-dev-a', 'istock-cache-drawings-dev-a', 'istock-cache-drawings-old', 'istock-cache-old']);
});
