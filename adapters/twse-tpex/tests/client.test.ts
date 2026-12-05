// E-3、E-4、E-9：速度、被擋時退避、請求裡沒有使用者的資訊；E-2 的「不存半套」與 E-4 的「另一個網站照抓」用 fetchOfficialEvents 驗。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FetchLike } from '../src/index.ts';
import { BlockedError, createSiteClient, fetchOfficialEvents, REPORTS, USER_AGENT, yearChunks } from '../src/index.ts';

/** 可以控制的時鐘與假的網站：記下每個請求的時間、網址、標頭與內容。 */
function fakeSite(respond: (url: string, body: string | undefined) => { status: number; text: string }) {
  let clock = 1_000_000;
  const calls: { at: number; url: string; method: string; headers: Record<string, string>; body: string | undefined }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ at: clock, url, method: init.method, headers: init.headers, body: init.body });
    clock += 50;
    const r = respond(url, init.body);
    return { status: r.status, text: async () => r.text };
  };
  return {
    calls,
    now: () => clock,
    advance: (ms: number) => { clock += ms; },
    sleep: async (ms: number) => { clock += ms; },
    fetch,
  };
}

const empty = (url: string) => ({ status: 200, text: JSON.stringify(url.includes('twse') ? { stat: '很抱歉，沒有符合條件的資料!' } : { tables: [{ data: [], totalCount: 0 }] }) });

test('E-3 同一個網站的請求一個一個來，任兩個之間至少 2 秒；兩個網站各算各的', async () => {
  const site = fakeSite(empty);
  const client = createSiteClient({ fetch: site.fetch, now: site.now, sleep: site.sleep });
  await Promise.all([
    ...[1, 2, 3].map(() => client.request('TWSE', { url: 'https://www.twse.com.tw/x' })),
    ...[1, 2].map(() => client.request('TPEX', { url: 'https://www.tpex.org.tw/x', form: { a: '1' } })),
  ]);
  for (const host of ['twse', 'tpex']) {
    const times = site.calls.filter((c) => c.url.includes(host)).map((c) => c.at);
    for (let i = 1; i < times.length; i++) assert.ok(times[i]! - times[i - 1]! >= 2_000, `${host} ${times}`);
  }
});

test('E-9 請求只有網址、日期表單與一般的標頭', async () => {
  const site = fakeSite(empty);
  const client = createSiteClient({ fetch: site.fetch, now: site.now, sleep: site.sleep });
  await fetchOfficialEvents(client, { today: '2026-03-01', from: '2026-01-01' });
  assert.ok(site.calls.length >= REPORTS.length);
  for (const c of site.calls) {
    assert.deepEqual(Object.keys(c.headers).sort(), c.method === 'POST' ? ['Accept', 'Content-Type', 'User-Agent'] : ['Accept', 'User-Agent']);
    assert.equal(c.headers['User-Agent'], USER_AGENT);
    assert.match(c.url, /^https:\/\/www\.(twse\.com\.tw|tpex\.org\.tw)\/[A-Za-z0-9/-]+(\?startDate=\d{8}&endDate=\d{8}&response=json)?$/);
    if (c.body !== undefined) assert.match(c.body, /^startDate=\d{4}%2F\d{2}%2F\d{2}&endDate=\d{4}%2F\d{2}%2F\d{2}&response=json$/);
  }
});

test('E-4 被擋：403 或封鎖頁時停 10 分鐘、再一次 1 小時，停的時候不送請求；時間到了接著抓，成功一次就歸零', async () => {
  let blocked = true;
  const site = fakeSite(() => (blocked ? { status: 200, text: '<html>blocked</html>' } : { status: 200, text: '{"stat":"OK","data":[]}' }));
  const client = createSiteClient({ fetch: site.fetch, now: site.now, sleep: site.sleep });
  await assert.rejects(client.request('TWSE', { url: 'https://www.twse.com.tw/a' }), BlockedError);
  const first = client.state('TWSE').blockedUntil - site.now();
  assert.ok(first > 9 * 60_000 && first <= 10 * 60_000, String(first));
  const sent = site.calls.length;
  await assert.rejects(client.request('TWSE', { url: 'https://www.twse.com.tw/a' }), BlockedError);
  assert.equal(site.calls.length, sent, '停的時候不送');
  site.advance(10 * 60_000);
  await assert.rejects(client.request('TWSE', { url: 'https://www.twse.com.tw/a' }), BlockedError);
  const second = client.state('TWSE').blockedUntil - site.now();
  assert.ok(second > 59 * 60_000 && second <= 60 * 60_000, String(second));
  site.advance(60 * 60_000);
  blocked = false;
  assert.deepEqual(await client.request('TWSE', { url: 'https://www.twse.com.tw/a' }), { stat: 'OK', data: [] });
  blocked = true;
  await assert.rejects(client.request('TWSE', { url: 'https://www.twse.com.tw/a' }), BlockedError);
  assert.ok(client.state('TWSE').blockedUntil - site.now() <= 10 * 60_000, '成功一次就從 10 分鐘重新算');
  assert.equal(client.state('TWSE').blocks, 3);
  await assert.rejects(createSiteClient({ fetch: async () => ({ status: 429, text: async () => '{}' }) }).request('TPEX', { url: 'https://www.tpex.org.tw/a' }), BlockedError);
});

test('一年一段：頭尾那一年只到給的日子', () => {
  assert.deepEqual(yearChunks('2024-05-01', '2026-02-03'), [['2024-05-01', '2024-12-31'], ['2025-01-01', '2025-12-31'], ['2026-01-01', '2026-02-03']]);
});

test('E-2、E-4 抓事件：一種表格式壞了那種表整份不算、別的表照抓；一個網站被擋，那個網站剩下的不抓、另一個網站照抓', async () => {
  const site = fakeSite((url) => {
    if (url.includes('twse')) {
      if (url.includes('TWT49U') && url.includes('startDate=2026')) return { status: 200, text: JSON.stringify({ stat: 'OK', data: [['115/01/02', '000011']] }) };
      if (url.includes('TWT49U')) return { status: 200, text: JSON.stringify({ stat: 'OK', data: [['114/07/01', '000011', '甲', '10.00', '9.50']] }) };
      return { status: 200, text: JSON.stringify({ stat: 'OK', data: [['115/01/05', '000012', '乙', '20.00', '10.00']] }) };
    }
    return { status: 403, text: '' };
  });
  const client = createSiteClient({ fetch: site.fetch, now: site.now, sleep: site.sleep });
  const result = await fetchOfficialEvents(client, { today: '2026-03-01', from: '2025-01-01' });
  const by = Object.fromEntries(result.reports.map((r) => [r.report, r]));
  assert.equal(by['twse.dividend']?.result, 'format');
  assert.equal(by['twse.reduction']?.result, 'ok');
  assert.equal(by['twse.reduction']?.rows, 2);
  assert.ok(result.rows.every((r) => r.report !== 'twse.dividend'), '壞掉的那種表一筆都不收（2025 年那段讀得懂也不收）');
  assert.deepEqual(['tpex.dividend', 'tpex.reduction', 'tpex.parValue', 'tpex.etfSplit', 'tpex.etfReverse'].map((id) => by[id]?.result), ['blocked', 'blocked', 'blocked', 'blocked', 'blocked']);
  assert.equal(site.calls.filter((c) => c.url.includes('tpex')).length, 1, '被擋之後那個網站不再送');
});
