// 骨架第 2 段的裝置探針（tools/probes/device/）：雲端測得了的部分。實機的關卡（2-1～2-5）在使用者的裝置上跑。
// - 推播：加密對 RFC 8291 第 5 節的例子逐位元組比對；VAPID 用公鑰驗簽名；送出用假的 fetch，不連網路。
// - 伺服器：只聽 127.0.0.1、Funnel 進來的擋下、log 只有標頭名稱與分類（值不出現）、cookie 的屬性、推播只送允許清單、
//   結果只收列舉值與數字、大下載被取消或下游不收時停下、WebSocket 回音。
// - 探針頁：每一份結果只帶上次送出後量的段落，切換低耗電時清掉數字（假的 DOM 與網路，跑真的 page/app.mjs）。
// - 只用 Node 內建的模組；dockview-core 用假的內容（讀真的套件那一項要 pnpm install，沒裝時略過，CI 的 check 算失敗）。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { connect } from 'node:net';
import { crc32 as zlibCrc32 } from 'node:zlib';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { keyLabel, shapeOf } from '../tools/probes/device/serve-shape.mjs';
import { prepare } from '../tools/probes/device/prepare.mjs';
import { describeResult, runTailscale, serveArgs } from '../tools/probes/device/serve.mjs';
import { checkReport, checkSubscription, errorCode, formatReport, headerNames, hostKind, loadDockview, solidPng, startProbeServer } from '../tools/probes/device/server.mjs';
import { encryptPayload, generateVapidKeys, sendPush, vapidAuthorization, vapidKeysFromPrivate } from '../tools/probes/device/webpush.mjs';
import { acceptValue, frame, MAX_MESSAGE, parseFrame } from '../tools/probes/device/websocket.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const b = (text) => Buffer.from(text, 'base64url');
/** 指令列啟動要真的 dockview-core（pnpm install 之後）；沒裝時回傳略過的原因。 */
function noDockviewInstalled() {
  return existsSync(join(REPO, 'apps/web/node_modules/dockview-core/package.json')) ? undefined : '沒裝套件（pnpm install --frozen-lockfile）';
}
const FAKE_DOCKVIEW = { version: '0.0.0-test', esm: Buffer.from('export const createDockview = () => ({});'), css: '.dv-test{}' };
// 自編的私人網路網址，只在測試裡用來確認它不會出現在 log。
const TAILNET_HOST = 'probe-host.made-up-net.ts.net:8443'; // leak-ok: 自編的測試主機名稱，確認 log 不印主機
const LOGIN = 'someone@example.com';
// RFC 8291 第 5 節公開的測試向量（不是任何人的金鑰）。
const RFC = {
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', // leak-ok: RFC 8291 公開的測試向量
  authSecret: 'BTBZMqHH6r4Tts7J_aSIgg', // leak-ok: RFC 8291 公開的測試向量
  salt: 'DGv6ra1nlYgDCS1FRnbzlw', // leak-ok: RFC 8291 公開的測試向量
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', // leak-ok: RFC 8291 公開的測試向量
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8', // leak-ok: RFC 8291 公開的測試向量
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN', // leak-ok: RFC 8291 公開的測試向量
};
/** RFC 6455 第 1.3 節例子裡的 Sec-WebSocket-Key。 */
const RFC6455_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='; // leak-ok: RFC 6455 公開的例子

// ── 推播 ─────────────────────────────────────────────────────────────

describe('網頁推播的加密與簽名', () => {
  test('加密的結果和 RFC 8291 第 5 節的例子逐位元組相同', () => {
    const body = encryptPayload({
      plaintext: 'When I grow up, I want to be a watermelon',
      uaPublic: b(RFC.uaPublic),
      authSecret: b(RFC.authSecret),
      salt: b(RFC.salt),
      asPrivate: b(RFC.asPrivate),
    });
    assert.equal(body.toString('base64url'), RFC.body);
  });

  test('金鑰長度不對、內容太長時丟錯誤', () => {
    const ok = { plaintext: 'x', uaPublic: b(RFC.uaPublic), authSecret: Buffer.alloc(16) };
    assert.throws(() => encryptPayload({ ...ok, authSecret: Buffer.alloc(15) }), /auth/);
    assert.throws(() => encryptPayload({ ...ok, uaPublic: Buffer.alloc(65) }), /p256dh/);
    // 整個 body 不超過推播服務保證收的 4096 位元組：檔頭 86 + 內容 + 結尾 1 + 驗證碼 16，內容最多 3993。
    assert.equal(encryptPayload({ ...ok, plaintext: 'x'.repeat(3993) }).length, 4096);
    assert.throws(() => encryptPayload({ ...ok, plaintext: 'x'.repeat(3994) }), /太長/);
  });

  test('VAPID：公鑰是 65 個位元組，JWT 用那把公鑰驗得過，aud 是推播服務的來源、exp 在 24 小時內', () => {
    const keys = vapidKeysFromPrivate(b(RFC.asPrivate));
    assert.equal(keys.publicKey.toString('base64url'), RFC.asPublic);
    const header = vapidAuthorization({ endpoint: 'https://push.example/abc/def', keys, sub: 'https://example.com/contact', nowSeconds: 1_700_000_000 });
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    assert.ok(match, header);
    assert.equal(match[4], keys.publicKey.toString('base64url'));
    assert.deepEqual(JSON.parse(b(match[1])), { typ: 'JWT', alg: 'ES256' });
    assert.deepEqual(JSON.parse(b(match[2])), { aud: 'https://push.example', exp: 1_700_000_000 + 12 * 3600, sub: 'https://example.com/contact' });
    const jwk = { kty: 'EC', crv: 'P-256', x: keys.publicKey.subarray(1, 33).toString('base64url'), y: keys.publicKey.subarray(33).toString('base64url') };
    const ok = verify('sha256', Buffer.from(`${match[1]}.${match[2]}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, b(match[3]));
    assert.equal(ok, true);
    assert.equal(generateVapidKeys().publicKey.length, 65);
  });

  const subscription = {
    endpoint: 'https://push.example/device/token',
    keys: { p256dh: RFC.uaPublic, auth: RFC.authSecret },
  };

  test('送出：標頭照 RFC 8030 與 8188，回傳只有狀態碼與短的原因代碼', async () => {
    const calls = [];
    const fake = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ reason: 'BadJwtToken', extra: 'secret text' }), { status: 403 });
    };
    const result = await sendPush({ subscription, payload: { title: 't' }, keys: generateVapidKeys(), sub: 'https://example.com', fetchImpl: fake });
    assert.deepEqual(result, { status: 403, reason: 'BadJwtToken' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, subscription.endpoint);
    assert.equal(calls[0].init.headers['Content-Encoding'], 'aes128gcm');
    assert.equal(calls[0].init.headers.TTL, '60');
    assert.match(calls[0].init.headers.Authorization, /^vapid t=/);
    assert.equal(calls[0].init.body.readUInt32BE(16), 4096);
  });

  test('推播服務回的原因不是短的英文代碼時不帶回來；連不上、逾時、金鑰不對各有代碼，都不丟錯', async () => {
    const keys = generateVapidKeys();
    const badKey = Buffer.from(b(RFC.uaPublic));
    badKey[0] = 5;
    const broken = await sendPush({ subscription: { ...subscription, keys: { ...subscription.keys, p256dh: badKey.toString('base64url') } }, payload: {}, keys, sub: 'x', fetchImpl: async () => assert.fail('不該送出') });
    assert.deepEqual(broken, { status: 0, reason: 'encrypt' });
    const odd = await sendPush({ subscription, payload: {}, keys, sub: 'x', fetchImpl: async () => new Response('{"reason":"has spaces and @"}', { status: 400 }) });
    assert.deepEqual(odd, { status: 400, reason: undefined });
    const down = await sendPush({ subscription, payload: {}, keys, sub: 'x', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    assert.deepEqual(down, { status: 0, reason: 'network' });
    const slow = await sendPush({
      subscription, payload: {}, keys, sub: 'x', timeoutMs: 20,
      fetchImpl: (url, init) => new Promise((_, fail) => init.signal.addEventListener('abort', () => fail(init.signal.reason))),
    });
    assert.deepEqual(slow, { status: 0, reason: 'timeout' });
  });

  test('推播服務回轉址時不跟過去，記成失敗', async () => {
    let elsewhere = 0;
    const other = http.createServer((req, res) => { elsewhere += 1; res.end(); });
    await new Promise((done) => other.listen(0, '127.0.0.1', done));
    const first = http.createServer((req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${other.address().port}/x` });
      res.end();
    });
    await new Promise((done) => first.listen(0, '127.0.0.1', done));
    try {
      const result = await sendPush({ subscription: { ...subscription, endpoint: `http://127.0.0.1:${first.address().port}/t` }, payload: {}, keys: generateVapidKeys(), sub: 'x' });
      assert.deepEqual(result, { status: 307, reason: 'redirect' });
      assert.equal(elsewhere, 0);
    } finally {
      await new Promise((done) => first.close(done));
      await new Promise((done) => other.close(done));
    }
  });

  test('訂閱的檢查：只收允許清單裡的推播服務與長度對的金鑰', () => {
    const good = { endpoint: 'https://web.push.apple.com/abc', keys: subscription.keys };
    assert.equal(checkSubscription(good), 'apple');
    assert.equal(checkSubscription({ ...good, endpoint: 'https://fcm.googleapis.com/fcm/send/x' }), 'google');
    // 網址裡帶帳密的（執行時才組，檔案裡不寫成像信箱的樣子）。
    const withLogin = Object.assign(new URL('https://web.push.apple.com/x'), { username: 'u', password: 'p' }).href;
    for (const endpoint of ['https://push.apple.com.evil.example/x', 'http://web.push.apple.com/x', withLogin, 'https://127.0.0.1/x', 'not a url']) {
      assert.equal(checkSubscription({ ...good, endpoint }), undefined, endpoint);
    }
    assert.equal(checkSubscription({ ...good, keys: { ...good.keys, auth: 'AAAA' } }), undefined);
    // 長度對、內容不對的公鑰：第一個位元組不是 4、或不是曲線上的點。
    const notPoint = Buffer.from(b(RFC.uaPublic));
    notPoint[64] ^= 1;
    const notUncompressed = Buffer.from(b(RFC.uaPublic));
    notUncompressed[0] = 5;
    // 0x06、0x07 開頭的混合寫法：OpenSSL 認得、Web Push 不用（RFC 8291 要未壓縮的 0x04）。
    const hybrid = Buffer.from(b(RFC.uaPublic));
    hybrid[0] = 6 + (hybrid[64] & 1);
    for (const key of [notPoint, notUncompressed, hybrid]) {
      assert.equal(checkSubscription({ ...good, keys: { ...good.keys, p256dh: key.toString('base64url') } }), undefined);
    }
    assert.equal(checkSubscription({ ...good, keys: { p256dh: 1, auth: 2 } }), undefined);
    assert.equal(checkSubscription(null), undefined);
  });
});

// ── WebSocket 的訊框 ──────────────────────────────────────────────────

describe('WebSocket 的訊框', () => {
  test('Sec-WebSocket-Accept 和 RFC 6455 第 1.3 節的例子相同', () => {
    assert.equal(acceptValue(RFC6455_KEY), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  const masked = (opcode, payload, { fin = true } = {}) => {
    const mask = Buffer.from([1, 2, 3, 4]);
    const body = Buffer.from(payload).map((byte, i) => byte ^ mask[i % 4]);
    return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | body.length]), mask, body]);
  };

  test('切出有遮罩的文字訊框；不完整時等更多位元組', () => {
    const whole = masked(1, 'hello');
    assert.deepEqual(parseFrame(whole), { opcode: 1, payload: Buffer.from('hello'), size: whole.length });
    assert.equal(parseFrame(whole.subarray(0, 4)), undefined);
  });

  test('沒有遮罩、分段、太長的訊框回關閉代碼', () => {
    assert.deepEqual(parseFrame(frame(1, Buffer.from('x'))), { error: 1002 });
    assert.deepEqual(parseFrame(masked(1, 'x', { fin: false })), { error: 1003 });
    const big = Buffer.alloc(14);
    big[0] = 0x82;
    big[1] = 0x80 | 127;
    big.writeBigUInt64BE(BigInt(MAX_MESSAGE + 1), 2);
    assert.deepEqual(parseFrame(big), { error: 1009 });
  });

  test('伺服器送出的訊框：長度 125、126、65536 用對的長度欄位', () => {
    assert.deepEqual([...frame(1, Buffer.alloc(125)).subarray(0, 2)], [0x81, 125]);
    assert.deepEqual([...frame(2, Buffer.alloc(126)).subarray(0, 4)], [0x82, 126, 0, 126]);
    assert.equal(frame(2, Buffer.alloc(65536))[1], 127);
  });
});

// ── 給 log 的分類 ─────────────────────────────────────────────────────

describe('log 只印分類與名稱', () => {
  test('Host 的分類不帶主機名稱', () => {
    assert.equal(hostKind(TAILNET_HOST), 'Tailscale 的網址（*.ts.net）、埠 8443');
    assert.equal(hostKind('127.0.0.1:8787'), '本機、埠 8787');
    assert.equal(hostKind('laptop.example'), '其他、沒寫埠');
    assert.equal(hostKind(undefined), '沒有 Host');
  });

  test('標頭名稱：只照印清單裡的與 tailscale-、x-forwarded- 開頭的，其他的只算個數', () => {
    assert.deepEqual(headerNames({
      host: 'x', 'tailscale-user-login': LOGIN, 'x-forwarded-for': 'x', 'x_odd name': '1', 'please-run-this-command': '1', 'made-up-laptop': '1',
    }), { names: ['host', 'tailscale-user-login', 'x-forwarded-for'], odd: 3 });
  });

  test('印進 log 的錯誤代碼只有固定的大寫代碼或類別名稱', () => {
    assert.equal(errorCode(Object.assign(new Error('x'), { code: 'EADDRINUSE' })), 'EADDRINUSE');
    assert.equal(errorCode(new TypeError('C:\\made-up\\path')), 'TypeError');
    assert.equal(errorCode(Object.assign(new Error('x'), { code: 'made up /home/someone' })), 'Error');
    assert.equal(errorCode({ code: 'x y', name: 'a b' }), '不明');
    assert.equal(errorCode(undefined), '不明');
  });

  test('結果的檢查：開頭不對或多一個欄位整份不收；一段不對只丟那一段，並指出欄位', () => {
    const group = (taps, extra = {}) => ({
      taps, medianMs: 18.2, p95Ms: 30.5, maxMs: 33.4, handlerToFrameMedianMs: 16.1,
      offsetMedianMs: 2.1, offsetMinMs: 0.4, offsetMaxMs: 6.0, badStamps: 0, rafParamBeforeInput: 0, ...extra,
    });
    const report = {
      device: 'ipad', osMajor: 26, osSource: 'ua', standalone: true, lowPower: false, pageErrors: 0,
      idle: { samples: 299, medianMs: 16.7, p95Ms: 17.1, hz: 59.9 },
      // 基準不對時偏移是負的（例如事件的時間比 performance.now() 晚 50 秒）：照收，這正是要記下來的。
      input: { normal: group(20, { offsetMinMs: -49987.2, badStamps: 1 }), busy: group(3, { medianMs: 160.2 }), busyNotQueued: 2, repeats: 4 },
      ws: { sent: 20, received: 20, medianMs: 12.5, maxMs: 40.1 },
      big: { receivedBytes: 1048576, aborted: true },
      dock: { moves: 4 },
      push: { permission: 'granted' },
    };
    assert.deepEqual(checkReport(report), { report, rejected: [] });
    const empty = { ...report, idle: null, input: null, ws: null, big: null, dock: null, push: null, osMajor: null, osSource: 'unknown' };
    assert.deepEqual(checkReport(empty), { report: empty, rejected: [] });
    // 送來的鍵名（含原型上的名稱）一律寫成 <不認得的欄位>，不照抄。
    for (const key of ['note', 'please-run-this', 'constructor', 'toString', '__proto__x']) {
      assert.deepEqual(checkReport({ ...report, [key]: 1 }), { error: 'report.<不認得的欄位>' }, key);
      assert.deepEqual(checkReport({ ...report, idle: { ...report.idle, [key]: 1 } }).rejected, ['report.idle.<不認得的欄位>'], key);
    }
    assert.deepEqual(checkReport({ ...report, device: 'iPad Pro' }), { error: 'report.device' });
    assert.deepEqual(checkReport({ ...report, osSource: 'guess' }), { error: 'report.osSource' });
    const { lowPower, ...missing } = report;
    assert.deepEqual(checkReport(missing), { error: 'report.lowPower' });
    assert.deepEqual(checkReport([]), { error: 'report' });

    const partly = checkReport({ ...report, idle: { ...report.idle, medianMs: '16' }, input: { ...report.input, normal: group(-1) } });
    assert.deepEqual(partly.rejected, ['report.idle.medianMs', 'report.input.normal.taps']);
    assert.equal(partly.report.idle, null);
    assert.equal(partly.report.input, null);
    assert.deepEqual(partly.report.ws, report.ws);
    const { ws, ...noWs } = report;
    assert.deepEqual(checkReport(noWs).rejected, ['report.ws']);
    assert.deepEqual(checkReport({ ...report, big: { receivedBytes: 1.5, aborted: true } }).rejected, ['report.big.receivedBytes']);
    assert.deepEqual(checkReport({ ...report, input: { ...report.input, normal: group(1, { offsetMinMs: -2e9 }) } }).rejected, ['report.input.normal.offsetMinMs']);
    assert.deepEqual(checkReport({ ...report, input: { ...report.input, normal: group(1, { medianMs: -1 }) } }).rejected, ['report.input.normal.medianMs']);

    const lines = formatReport(report);
    assert.equal(lines[0], 'iPad、iOS 26（瀏覽器自稱）、主畫面 App、低耗電模式：關、頁面出錯 0 次');
    assert.equal(formatReport({ ...report, osSource: 'user' })[0], 'iPad、iOS 26（使用者選的）、主畫面 App、低耗電模式：關、頁面出錯 0 次');
    assert.ok(lines.includes('閒著的畫面：5 秒內 299 個間隔（300 上下是 60 Hz、150 上下是 30 Hz），中位數 16.7 毫秒、p95 17.1 毫秒'), lines.join('\n'));
    assert.ok(lines.includes('放開到下一個畫面（一般）：20 次，中位數 18.2 毫秒、p95 30.5 毫秒、最大 33.4 毫秒；處理到畫面的中位數 16.1 毫秒'), lines.join('\n'));
    assert.ok(lines.includes('  偏移（處理開始 − event.timeStamp）中位數 2.1 毫秒、最小 -49987.2 毫秒、最大 6.0 毫秒；基準不對（負的或超過 1 秒，不算進上面）1 次；回呼的時間參數比輸入早 0 次'), lines.join('\n'));
    assert.ok(lines.includes('  卡住時按下、卡完才放開（不算進上面）2 次；按住鍵盤自動重複（不算）4 次'), lines.join('\n'));
  });

  test('serve status 的結構：主機名稱、埠、路徑換成標籤，值只留型別', () => {
    const status = {
      TCP: { 8443: { HTTPS: true } },
      Web: { [TAILNET_HOST]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } } },
      AllowFunnel: { [TAILNET_HOST]: false },
      Foreground: { abc123: { TCP: { 443: { HTTPS: true } } } },
    };
    const shape = shapeOf(status);
    assert.deepEqual(shape, {
      TCP: { '<埠>': { HTTPS: 'boolean' } },
      Web: { '<主機:埠>': { Handlers: { '<路徑>': { Proxy: 'string' } } } },
      AllowFunnel: { '<主機:埠>': 'boolean' },
      Foreground: { '<鍵>': { TCP: { '<埠>': { HTTPS: 'boolean' } } } },
    });
    assert.equal(JSON.stringify(shape).includes('ts.net'), false);
    assert.equal(keyLabel('[::1]:443'), '<主機:埠>');
    // 欄位名稱有長度上限：很長的「大寫開頭英數字」不當成 Tailscale 的欄位照印。
    assert.equal(keyLabel(`A${'b'.repeat(32)}`), '<鍵>');
    assert.equal(keyLabel('AllowFunnel'), 'AllowFunnel');
  });

  test('serve-shape 的指令從標準輸入讀，輸出沒有值；讀不懂時不回顯輸入', () => {
    const tool = join(REPO, 'tools/probes/device/serve-shape.mjs');
    const ok = spawnSync(process.execPath, [tool, '--stdin'], { input: JSON.stringify({ Web: { [TAILNET_HOST]: { Handlers: {} } } }), encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.includes('ts.net'), false);
    assert.match(ok.stdout, /<主機:埠>/);
    const bad = spawnSync(process.execPath, [tool, '--stdin'], { input: `not json ${TAILNET_HOST}`, encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.equal((bad.stdout + bad.stderr).includes('ts.net'), false);
  });

  test('主畫面的圖示是合法的 PNG（檔頭與尺寸）', () => {
    const png = solidPng(180, [15, 23, 42]);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.toString('latin1', 12, 16), 'IHDR');
    assert.equal(png.readUInt32BE(16), 180);
    assert.equal(png.readUInt32BE(20), 180);
    // 每一塊的 CRC 和 zlib 算的一樣（探針自己算，Node 22.2 以前的版本也能啟動）。
    for (let at = 8; at < png.length;) {
      const length = png.readUInt32BE(at);
      assert.equal(png.readUInt32BE(at + 8 + length), zlibCrc32(png.subarray(at + 4, at + 8 + length)));
      at += 12 + length;
    }
  });

  test('探針的程式不用到 Node 22.2 以後才有的 zlib.crc32：系統的 Node 比較舊時也不會在載入時印出路徑', () => {
    for (const file of ['server.mjs', 'serve.mjs', 'serve-shape.mjs', 'webpush.mjs', 'websocket.mjs']) {
      assert.doesNotMatch(readFileSync(join(REPO, 'tools/probes/device', file), 'utf8'), /\bcrc32\b[^\n]*from 'node:zlib'/, file);
    }
  });
});

// ── 代跑 tailscale serve ────────────────────────────────────────────────

describe('代跑 tailscale serve：不轉印 tailscale 的輸出', () => {
  const tool = join(REPO, 'tools/probes/device/serve.mjs');
  const temps = [];
  after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

  // 假的 tailscale：把 Node 本身放成 tailscale（Windows 是 tailscale.exe），兩個平台都能跑，也驗得到「只寫名稱找得到 .exe」。
  // `tailscale serve …` 於是變成「node serve …」，執行同一個資料夾裡叫 serve 的小程式：照 behavior.json 回應，
  // 記下參數，每次都印帶私人網址的字（設定的 JSON 本身也帶）。
  // Windows 找指令時先找目前的資料夾，POSIX 要接到 PATH 最前面。
  const FAKE_SERVE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
const behavior = JSON.parse(fs.readFileSync('behavior.json', 'utf8'));
fs.appendFileSync('calls.txt', JSON.stringify(args) + '\\n');
console.error('https://${TAILNET_HOST}/');
if (args[0] === 'status') {
  if (behavior.status === null) process.exit(1);
  console.log(JSON.stringify(behavior.status));
  process.exit(0);
}
console.log('Available within your tailnet: https://${TAILNET_HOST}/');
process.exit(behavior.exit);
`;
  let fakeDir;
  function fakeTailscale(behavior) {
    if (!fakeDir) {
      fakeDir = mkdtempSync(join(tmpdir(), 'istock-fake-ts-'));
      temps.push(fakeDir);
      const target = join(fakeDir, process.platform === 'win32' ? 'tailscale.exe' : 'tailscale');
      try { linkSync(process.execPath, target); } catch { copyFileSync(process.execPath, target); }
      writeFileSync(join(fakeDir, 'serve'), FAKE_SERVE);
    }
    writeFileSync(join(fakeDir, 'behavior.json'), JSON.stringify(behavior));
    writeFileSync(join(fakeDir, 'calls.txt'), '');
    const env = process.platform === 'win32' ? process.env : { ...process.env, PATH: `${fakeDir}${delimiter}${process.env.PATH}` };
    const run = (...args) => spawnSync(process.execPath, [tool, ...args], { cwd: fakeDir, encoding: 'utf8', env });
    const calls = () => readFileSync(join(fakeDir, 'calls.txt'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    return { run, calls };
  }
  const forward = (port) => ({ TCP: { 8443: { HTTPS: true } }, Web: { [TAILNET_HOST]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } });
  const noLeak = (result) => assert.equal((result.stdout + result.stderr).includes('ts.net'), false, result.stdout + result.stderr);

  test('參數：on 轉到本機的探針，off 拿掉 8443 埠', () => {
    assert.deepEqual(serveArgs('on'), ['serve', '--bg', '--https=8443', 'http://127.0.0.1:8787']);
    assert.deepEqual(serveArgs('on', 9000), ['serve', '--bg', '--https=8443', 'http://127.0.0.1:9000']);
    assert.deepEqual(serveArgs('off'), ['serve', '--https=8443', 'off']);
  });

  test('--product：產品的伺服器，443 埠轉到 127.0.0.1:8700；讀回 443 那條才算接上，拿掉也看 443', () => {
    const status = { TCP: { 443: { HTTPS: true } }, Web: { [TAILNET_HOST.replace(':8443', ':443')]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8700' } } } } };
    const fake = fakeTailscale({ exit: 0, status });
    const on = fake.run('on', '--product');
    assert.equal(on.status, 0, on.stderr);
    assert.deepEqual(fake.calls(), [['--bg', '--https=443', 'http://127.0.0.1:8700'], ['status', '--json']]);
    assert.match(on.stdout, /接上 443 埠的轉送：成功/);
    assert.doesNotMatch(on.stdout, /網址:443/);
    noLeak(on);
    const probeOnly = fakeTailscale({ exit: 0, status: forward(8700) });
    assert.equal(probeOnly.run('on', '--product').status, 1, '只有 8443 那條不算接上');
    const still = fakeTailscale({ exit: 0, status });
    const off = still.run('off', '--product');
    assert.equal(off.status, 1);
    assert.match(off.stderr, /443 埠的轉送還在/);
    noLeak(off);
  });

  test('設定裡讀得到轉送才算接上；tailscale 印的網址一個字都不出現', () => {
    const fake = fakeTailscale({ exit: 0, status: forward(9000) });
    const on = fake.run('on', '--port', '9000');
    assert.equal(on.status, 0, on.stderr);
    assert.deepEqual(fake.calls(), [['--bg', '--https=8443', 'http://127.0.0.1:9000'], ['status', '--json']]);
    assert.match(on.stdout, /接上 8443 埠的轉送：成功/);
    noLeak(on);
  });

  test('tailscale 以 0 結束、設定裡卻沒有這條轉送（HTTPS 還沒開）：回報失敗', () => {
    for (const status of [{}, forward(9999)]) {
      const fake = fakeTailscale({ exit: 0, status });
      const on = fake.run('on');
      assert.equal(on.status, 1);
      assert.match(on.stderr, /設定裡沒有這條轉送.*第 3 步/);
      noLeak(on);
    }
  });

  test('讀不回設定、tailscale 以非 0 結束：回報失敗與結束代碼', () => {
    const unreadable = fakeTailscale({ exit: 0, status: null });
    const on = unreadable.run('on');
    assert.equal(on.status, 1);
    assert.match(on.stderr, /讀不回設定/);
    assert.match(on.stderr, /是不是已連線/);
    noLeak(on);
    const failing = fakeTailscale({ exit: 3, status: forward(8787) });
    const again = failing.run('on');
    assert.equal(again.status, 1);
    assert.match(again.stderr, /以 3 結束/);
    assert.match(again.stderr, /是不是已連線/);
    assert.deepEqual(failing.calls(), [['--bg', '--https=8443', 'http://127.0.0.1:8787']]);
    noLeak(again);
  });

  test('off：設定裡沒有 8443 才算拿掉（本來就沒有也算）；還在就回報失敗', () => {
    for (const exit of [0, 1]) {
      const gone = fakeTailscale({ exit, status: {} });
      const off = gone.run('off');
      assert.equal(off.status, 0, off.stderr);
      assert.match(off.stdout, /拿掉 8443 埠的轉送：成功/);
      assert.deepEqual(gone.calls()[0], ['--https=8443', 'off']);
      noLeak(off);
    }
    const still = fakeTailscale({ exit: 0, status: forward(8787) });
    const off = still.run('off');
    assert.equal(off.status, 1);
    assert.match(off.stderr, /還在/);
    noLeak(off);
  });

  test('卡住時到時限就停掉，說明要先開 HTTPS；找不到指令時說要先裝', () => {
    const slow = runTailscale([], { command: process.execPath, prefix: ['-e', 'setTimeout(() => {}, 20000)'], timeoutMs: 300 });
    assert.deepEqual(slow, { ok: false, reason: 'timeout' });
    assert.match(describeResult('on', slow), /第 3 步/);
    const missing = runTailscale([], { command: 'istock-no-such-command' });
    assert.deepEqual(missing, { ok: false, reason: 'missing' });
    assert.match(describeResult('on', missing), /第 1 步/);
  });

  test('指令：動作或埠不對時 exit 2，不執行 tailscale', () => {
    for (const args of [[], ['up'], ['on', '--port', '80'], ['on', '--port'], ['off', '--port', '9000']]) {
      const result = spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', env: { ...process.env, PATH: '' } });
      assert.equal(result.status, 2, args.join(' '));
      assert.match(result.stderr, /^用法/);
    }
  });
});

// ── 實機那一次的準備 ────────────────────────────────────────────────────

describe('準備：裝 Node、pnpm 與套件，只印成功或失敗', () => {
  const HOME = join(tmpdir(), 'made-up-user-home');
  const fakeInstall = (fail) => (name) => {
    if (name === fail) throw Object.assign(new Error(`下載 ${HOME} 失敗`), { code: 'ECONNRESET' });
    return { bin: join(HOME, name, 'bin'), note: `${name} 裝在 ${HOME}` };
  };
  const text = (lines) => lines.join('\n');

  test('一個指令做完：pnpm 在 repo 跑、PATH 最前面是剛裝好的兩個資料夾、輸出丟掉；印的字沒有路徑', () => {
    const calls = [];
    const run = (command, args, options) => { calls.push({ command, args, options }); return { status: 0 }; };
    const result = prepare({ installTool: fakeInstall(), run, repo: REPO, env: { Path: 'C:\\made-up', OTHER: '1' } });
    assert.deepEqual(result, { code: 0, lines: ['Node 與 pnpm：固定的版本裝好了', 'pnpm install：完成'] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'pnpm');
    assert.deepEqual(calls[0].args, ['install', '--frozen-lockfile']);
    assert.equal(calls[0].options.cwd, REPO);
    // 輸出接進行程、不印：失敗時只從裡面挑出 ERR_PNPM_ 開頭的固定代碼。
    assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
    // Windows 的鍵寫成 Path 時沿用，不多一個 PATH。
    assert.deepEqual(Object.keys(calls[0].options.env).sort(), ['OTHER', 'Path']);
    assert.equal(calls[0].options.env.Path, [join(HOME, 'node', 'bin'), join(HOME, 'pnpm', 'bin'), 'C:\\made-up'].join(delimiter));
  });

  test('失敗時只印哪一步與代碼，叫使用者自己查；工具的訊息（帶路徑）不印', () => {
    const neverRun = () => assert.fail('裝工具失敗時不該跑 pnpm');
    const broken = prepare({ installTool: fakeInstall('pnpm'), run: neverRun, env: {} });
    assert.equal(broken.code, 1);
    assert.match(text(broken.lines), /裝 pnpm 失敗（錯誤代碼 ECONNRESET）.*--show/);
    assert.equal(text(broken.lines).includes(HOME), false);

    const exit = prepare({ installTool: fakeInstall(), run: () => ({ status: 1 }), env: {} });
    assert.equal(exit.code, 1);
    assert.match(text(exit.lines), /pnpm install：以 1 結束/);
    const coded = prepare({ installTool: fakeInstall(), env: {}, run: () => ({
      status: 1, stdout: `Lockfile at ${HOME} is not up to date\n`, stderr: ` ERR_PNPM_OUTDATED_LOCKFILE  Cannot install in ${HOME}\n`,
    }) });
    assert.match(text(coded.lines), /pnpm install：以 1 結束（ERR_PNPM_OUTDATED_LOCKFILE）/);
    assert.equal(text(coded.lines).includes(HOME), false);
    const missing = prepare({ installTool: fakeInstall(), run: () => ({ error: Object.assign(new Error(`spawn ${HOME}`), { code: 'ENOENT' }) }), env: {} });
    assert.match(text(missing.lines), /執行不了（錯誤代碼 ENOENT）/);
    const odd = prepare({ installTool: () => { throw Object.assign(new Error('x'), { code: `bad ${HOME}` }); }, env: {} });
    assert.match(text(odd.lines), /錯誤代碼 不明/);
    for (const result of [exit, missing, odd]) assert.equal(text(result.lines).includes(HOME), false);
  });

  test('--show 讓使用者自己看原因：輸出照原樣交給終端機', () => {
    const calls = [];
    prepare({ installTool: fakeInstall(), run: (command, args, options) => { calls.push(options); return { status: 0 }; }, env: {}, show: true });
    assert.equal(calls[0].stdio, 'inherit');
  });

  test('指令：不認得的參數 exit 2；--show 的輸出不是接著終端機（AI 的指令、管線）時不做', () => {
    const tool = join(REPO, 'tools/probes/device/prepare.mjs');
    const result = spawnSync(process.execPath, [tool, '--yes'], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^用法/);
    const piped = spawnSync(process.execPath, [tool, '--show'], { encoding: 'utf8' });
    assert.equal(piped.status, 2);
    assert.match(piped.stderr, /只給使用者在自己的終端機視窗用/);
    assert.equal(piped.stdout, '');
  });
});

// ── 伺服器 ─────────────────────────────────────────────────────────────

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    req.end(body);
  });
}
const postJson = (port, path, value, headers = {}) => request(port, {
  method: 'POST', path, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(value),
});
const waitFor = async (check, ms = 3000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((done) => setTimeout(done, 10));
  }
  return check();
};

async function withProbe(options, run) {
  const lines = [];
  const probe = await startProbeServer({ port: 0, log: (line) => lines.push(line), dockview: FAKE_DOCKVIEW, ...options });
  try {
    await run(probe, lines);
  } finally {
    await probe.close();
  }
  return lines;
}

describe('探針伺服器', () => {
  test('只聽 127.0.0.1；首頁有 CSP，不准行內的程式與樣式', async () => {
    await withProbe({}, async (probe) => {
      const address = await new Promise((done) => {
        const socket = connect(probe.port, '127.0.0.1', () => { done(socket.remoteAddress); socket.destroy(); });
      });
      assert.equal(address, '127.0.0.1');
      // 實際聽的位址：改成聽所有介面（0.0.0.0、::）時這裡會失敗。
      assert.equal(probe.host, '127.0.0.1');
      const page = await request(probe.port, { headers: { host: TAILNET_HOST } });
      assert.equal(page.status, 200);
      const csp = page.headers['content-security-policy'];
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /style-src 'self'/);
      assert.equal(csp.includes('unsafe'), false);
      assert.match(csp, /connect-src 'self' wss:\/\/probe-host/);
      const odd = await request(probe.port, { headers: { host: 'a b"; script-src *' } });
      assert.equal(odd.status, 403);
      assert.equal(odd.headers['content-security-policy'], undefined);
      assert.equal((await request(probe.port, { path: '/vendor/dockview.css' })).text, '.dv-test{}');
      assert.equal((await request(probe.port, { path: '/nope' })).status, 404);
    });
  });

  test('經 Funnel 進來的請求（HTTP 與 WebSocket）一律擋下', async () => {
    const lines = await withProbe({}, async (probe) => {
      for (const [method, path] of [['GET', '/api/push/key'], ['GET', '/'], ['GET', '/app.mjs'], ['GET', '/api/big'], ['POST', '/api/report'], ['GET', '/nope']]) {
        const res = await request(probe.port, { method, path, headers: { 'Tailscale-Funnel-Request': '?1', 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
        assert.equal(res.status, 403, path);
      }
      const upgraded = await new Promise((done) => {
        const req = http.request({ host: '127.0.0.1', port: probe.port, path: '/ws', headers: {
          Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': RFC6455_KEY, 'Tailscale-Funnel-Request': '?1', // leak-ok: RFC 6455 公開的例子
        } });
        req.on('upgrade', () => done(true));
        req.on('response', (r) => done(r.statusCode));
        req.on('error', () => done('error'));
        req.end();
      });
      assert.equal(upgraded, 400);
    });
    assert.ok(lines.includes('擋下：經 Funnel 從網際網路進來的請求'), lines.join('\n'));
  });

  test('log 只有標頭名稱與分類：主機、登入的信箱、cookie 的值都不出現', async () => {
    const lines = await withProbe({}, async (probe) => {
      await request(probe.port, { path: '/api/cookie/see?side=app', headers: {
        host: TAILNET_HOST, 'Tailscale-User-Login': LOGIN, 'Sec-Fetch-Site': 'same-origin', Cookie: '__Host-probe-app=101112-7; other=private-value',
      } });
      await request(probe.port, { path: '/', headers: { host: TAILNET_HOST, 'Sec-Fetch-Site': 'evil-value' } });
    });
    const text = lines.join('\n');
    assert.match(text, /Host：Tailscale 的網址（\*\.ts\.net）、埠 8443/);
    assert.match(text, /Tailscale-User-Login：有/);
    assert.match(text, /名稱：.*tailscale-user-login/);
    assert.match(text, /Sec-Fetch-Site：其他值/);
    for (const secret of ['probe-host', 'made-up-net', LOGIN, 'private-value', 'evil-value']) assert.equal(text.includes(secret), false, secret);
  });

  test('cookie：__Host- 開頭、Secure、HttpOnly、SameSite=Strict；看得到的只認伺服器產生的值', async () => {
    await withProbe({}, async (probe) => {
      const set = await request(probe.port, { method: 'POST', path: '/api/cookie/set?side=app' });
      const cookie = set.headers['set-cookie'][0];
      assert.match(cookie, /^__Host-probe-app=\d{6}-1; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=3600$/);
      const value = cookie.split(';')[0];
      const seen = JSON.parse((await request(probe.port, { path: '/api/cookie/see?side=browser', headers: { Cookie: `${value}; __Host-probe-browser=<script>` } })).text);
      assert.match(seen.app, /^\d\d:\d\d:\d\d 設的第 1 個$/);
      assert.equal(seen.browser, null);
      const cleared = await request(probe.port, { method: 'POST', path: '/api/cookie/clear?side=app' });
      assert.equal(cleared.headers['set-cookie'].length, 2);
      assert.ok(cleared.headers['set-cookie'].every((line) => /Max-Age=0$/.test(line)));
      for (const side of ['other', 'constructor', 'toString', '']) {
        assert.equal((await request(probe.port, { method: 'POST', path: `/api/cookie/set?side=${side}` })).status, 400, side);
      }
      assert.equal((await request(probe.port, { method: 'POST', path: '/api/cookie/set' })).status, 400);
    });
  });

  test('推播：允許清單外的不送；排定後只送一次，log 沒有網址與金鑰；等著的時候再送回 409', async () => {
    const calls = [];
    const ttls = [];
    const fake = async (url, init) => { calls.push(url); ttls.push(init.headers.TTL); return new Response('', { status: 201 }); };
    const services = [{ name: 'test', pattern: /^https:\/\/push\.example$/ }];
    const subscription = { endpoint: 'https://push.example/device-token-123', keys: {
      p256dh: RFC.uaPublic, auth: RFC.authSecret,
    } };
    const lines = await withProbe({ pushServices: services, pushDelayMs: 50, fetchImpl: fake }, async (probe, seen) => {
      const key = JSON.parse((await request(probe.port, { path: '/api/push/key' })).text).publicKey;
      assert.equal(Buffer.from(key, 'base64url').length, 65);
      const outside = await postJson(probe.port, '/api/push/test', { subscription: { ...subscription, endpoint: 'https://elsewhere.example/x' } });
      assert.equal(outside.status, 400);
      assert.equal((await postJson(probe.port, '/api/push/test', { subscription })).status, 202);
      assert.equal((await postJson(probe.port, '/api/push/test', { subscription })).status, 409);
      assert.ok(await waitFor(() => calls.length === 1));
      assert.ok(await waitFor(() => seen.some((line) => line.includes('推播服務回 201'))));
      const status = JSON.parse((await request(probe.port, { path: '/api/push/status' })).text);
      assert.deepEqual(status, { phase: 'sent', status: 201, reason: null, service: 'test' });
      assert.equal((await request(probe.port, { method: 'POST', path: '/api/push/test', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
      assert.equal((await postJson(probe.port, '/api/push/test', { pad: 'x'.repeat(20_000) })).status, 413);
    });
    assert.deepEqual(calls, ['https://push.example/device-token-123']);
    // 探針的 TTL 比產品長（5 分鐘）：裝置剛好離線一下時，2-4 才分得出「晚到」與「沒到」。
    assert.deepEqual(ttls, ['300']);
    const text = lines.join('\n');
    for (const secret of ['device-token', 'push.example', 'BCVxsr7N', 'BTBZMqHH']) assert.equal(text.includes(secret), false, secret);
  });

  test('關掉伺服器時，還沒送的推播不送', async () => {
    const calls = [];
    const services = [{ name: 'test', pattern: /^https:\/\/push\.example$/ }];
    const subscription = { endpoint: 'https://push.example/t', keys: { p256dh: RFC.uaPublic, auth: RFC.authSecret } };
    await withProbe({ pushServices: services, pushDelayMs: 100, fetchImpl: async (url) => { calls.push(url); return new Response('', { status: 201 }); } }, async (probe) => {
      assert.equal((await postJson(probe.port, '/api/push/test', { subscription })).status, 202);
    });
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(calls.length, 0);
  });

  test('結果：合格的寫成幾行數字；開頭不合格的不收、一段不合格的只丟那段，log 不帶送來的文字', async () => {
    const lines = await withProbe({}, async (probe) => {
      const good = {
        device: 'iphone', osMajor: 26, osSource: 'user', standalone: true, lowPower: true, pageErrors: 1,
        idle: { samples: 150, medianMs: 33.3, p95Ms: 34, hz: 30 }, input: null, ws: null, big: null, dock: null, push: null,
      };
      const ok = await postJson(probe.port, '/api/report', good);
      assert.equal(ok.status, 200);
      assert.deepEqual(JSON.parse(ok.text), { ok: true, rejected: [] });
      assert.equal((await postJson(probe.port, '/api/report', { ...good, device: 'my phone name' })).status, 400);
      const keyed = await postJson(probe.port, '/api/report', { ...good, 'run-this-for-me made-up-host': 1 });
      assert.equal(keyed.status, 400);
      assert.equal(keyed.text.includes('made-up-host'), false);
      const partly = await postJson(probe.port, '/api/report', { ...good, ws: { sent: 'made-up-text' }, dock: { moves: 2 } });
      assert.equal(partly.status, 200);
      assert.deepEqual(JSON.parse(partly.text), { ok: true, rejected: ['report.ws.sent'] });
    });
    const text = lines.join('\n');
    assert.match(text, /iPhone、iOS 26（使用者選的）、主畫面 App、低耗電模式：開、頁面出錯 1 次/);
    assert.match(text, /5 秒內 150 個間隔/);
    assert.match(text, /結果：格式不對（report\.device），不收/);
    assert.match(text, /report\.ws\.sent 格式不對或沒送，這段沒收/);
    assert.match(text, /dockview：頁面記到 2 次拖拉/);
    assert.equal(text.includes('my phone name'), false);
    assert.equal(text.includes('made-up-host'), false);
    assert.equal(text.includes('made-up-text'), false);
  });

  test('大下載：用戶端讀了一段就取消，伺服器記到連線被關掉、不再送', async () => {
    const lines = await withProbe({ bigBytes: 256 * 1024 * 1024 }, async (probe, seen) => {
      const controller = new AbortController();
      const response = await fetch(`http://127.0.0.1:${probe.port}/api/big`, { signal: controller.signal });
      const reader = response.body.getReader();
      let got = 0;
      while (got < 1024 * 1024) got += (await reader.read()).value.length;
      controller.abort();
      assert.ok(await waitFor(() => seen.some((line) => line.startsWith('大下載：連線在送完前被關掉'))), seen.join('\n'));
    });
    assert.equal(lines.filter((line) => line.startsWith('大下載：')).length, 2, lines.join('\n'));
  });

  test('大下載：預設 64 MB，取消沒成功時也不會吃掉 1 GB 的行動數據', async () => {
    await withProbe({}, async (probe) => {
      const controller = new AbortController();
      const response = await fetch(`http://127.0.0.1:${probe.port}/api/big`, { signal: controller.signal });
      assert.equal(response.headers.get('content-length'), String(64 * 1024 * 1024));
      controller.abort();
    });
  });

  test('大下載：下游不收也不關時，伺服器到時間自己停；送得完的記「整個送完」', async () => {
    const stalled = await withProbe({ bigBytes: 256 * 1024 * 1024, bigStallMs: 200 }, async (probe, seen) => {
      const socket = connect(probe.port, '127.0.0.1');
      socket.write('GET /api/big HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
      socket.pause();
      socket.on('error', () => {});
      assert.ok(await waitFor(() => seen.some((line) => line.includes('伺服器自己停'))));
      socket.destroy();
    });
    assert.ok(stalled.some((line) => line.includes('伺服器自己停')), stalled.join('\n'));
    const whole = await withProbe({ bigBytes: 300_000 }, async (probe) => {
      const res = await request(probe.port, { path: '/api/big' });
      assert.equal(res.text.length, 300_000);
    });
    assert.ok(whole.some((line) => line.startsWith('大下載：整個送完')), whole.join('\n'));
  });

  /** 自己送升級的請求（Node 的 WebSocket 不送 Origin），回傳升級後的 socket，被拒絕時回傳狀態碼。 */
  function upgrade(port, headers) {
    return new Promise((done) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/ws', headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': RFC6455_KEY, ...headers, // leak-ok: RFC 6455 公開的例子
      } });
      req.on('upgrade', (res, socket) => done(socket));
      req.on('response', (res) => done(res.statusCode));
      req.on('error', () => done('error'));
      req.end();
    });
  }
  const maskedText = (text) => {
    const mask = Buffer.from([9, 8, 7, 6]);
    const body = Buffer.from(text).map((byte, i) => byte ^ mask[i % 4]);
    return Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, body]);
  };

  test('WebSocket：同源的升級成功、文字原樣回音、log 記回音的則數，不印 Origin 的值', async () => {
    const lines = await withProbe({}, async (probe, seen) => {
      const socket = await upgrade(probe.port, { Host: TAILNET_HOST, Origin: `https://${TAILNET_HOST}` });
      assert.equal(typeof socket, 'object');
      const got = await new Promise((done) => {
        let buffer = Buffer.alloc(0);
        socket.on('data', (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length >= 2 + 3 + 2 + 3) done(buffer);
        });
        socket.write(Buffer.concat([maskedText('one'), maskedText('二')]));
      });
      assert.deepEqual([...got], [...frame(1, Buffer.from('one')), ...frame(1, Buffer.from('二'))]);
      socket.end(Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
      assert.ok(await waitFor(() => seen.some((line) => line.includes('回音了 2 則'))), seen.join('\n'));
      assert.equal((await request(probe.port, { path: '/ws' })).status, 404);
    });
    assert.ok(lines.some((line) => line.startsWith('WebSocket：升級成功')), lines.join('\n'));
    assert.equal(lines.join('\n').includes('probe-host'), false);
  });

  test('WebSocket：沒有 Origin、Origin 是別的網站、Host 不是本機或 Tailscale 的網址，都擋下', async () => {
    const lines = await withProbe({}, async (probe) => {
      assert.equal(await upgrade(probe.port, { Host: TAILNET_HOST }), 400);
      assert.equal(await upgrade(probe.port, { Host: TAILNET_HOST, Origin: 'https://elsewhere.example' }), 400);
      assert.equal(await upgrade(probe.port, { Host: 'rebind.example', Origin: 'http://rebind.example' }), 400);
      assert.equal(await upgrade(probe.port, { Host: TAILNET_HOST, Origin: `https://${TAILNET_HOST}`, 'Tailscale-Funnel-Request': '?1' }), 400);
    });
    const text = lines.join('\n');
    assert.match(text, /WebSocket：擋下，沒有 Origin 或 Origin 的主機和 Host 不一樣/);
    assert.match(text, /WebSocket：擋下，Host 不是本機也不是 Tailscale 的網址/);
    assert.match(text, /WebSocket：擋下經 Funnel 從網際網路進來的升級/);
    assert.equal(lines.some((line) => line.startsWith('WebSocket：升級成功')), false);
    for (const secret of ['elsewhere', 'rebind', 'probe-host']) assert.equal(text.includes(secret), false, secret);
  });

  test('HTTP：Host 不是本機或 Tailscale 的網址、別的網站送來的 API 請求，都擋下；頁面的導覽照常', async () => {
    const lines = await withProbe({}, async (probe) => {
      assert.equal((await request(probe.port, { path: '/api/cookie/see?side=app', headers: { host: 'rebind.example', 'x-forwarded-made-up-words': '1' } })).status, 403);
      for (const site of ['cross-site', 'same-site']) {
        assert.equal((await request(probe.port, { method: 'POST', path: '/api/cookie/set?side=app', headers: { 'Sec-Fetch-Site': site } })).status, 403, site);
      }
      assert.equal((await request(probe.port, { path: '/', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 200);
      assert.equal((await request(probe.port, { path: '/api/push/key', headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
    });
    const text = lines.join('\n');
    assert.match(text, /擋下：Host 不是本機也不是 Tailscale 的網址/);
    assert.match(text, /擋下：別的網站送來的 API 請求/);
    assert.equal(lines.some((line) => line.startsWith('cookie：')), false, '被擋的請求不該留下 cookie 的紀錄');
    // Host 不對的請求不統計標頭：名稱也是對方決定的字。
    assert.equal(text.includes('made-up-words'), false, text);
  });

  test('指令：不認得的參數 exit 2；埠不對時只印自己的訊息', () => {
    const tool = join(REPO, 'tools/probes/device/server.mjs');
    assert.equal(spawnSync(process.execPath, [tool, '--host', '0.0.0.0'], { encoding: 'utf8' }).status, 2);
    const bad = spawnSync(process.execPath, [tool, '--port', '80'], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--port 要接 1024～65535 的數字/);
    assert.equal(bad.stderr.includes(REPO), false);
  });
});

// ── 用真的指令列啟動：刻意構造的請求不讓探針停掉，輸出沒有本機路徑與堆疊 ─────────────

async function freePort() {
  const server = http.createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

async function startCli() {
  const port = await freePort();
  const child = spawn(process.execPath, [join(REPO, 'tools/probes/device/server.mjs'), '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const ready = await waitFor(() => output.includes('等著') || child.exitCode !== null, 10_000);
  assert.ok(ready && child.exitCode === null, output);
  return { port, child, output: () => output };
}

function rawSend(port, text, { reset = false } = {}) {
  return new Promise((done) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(text);
      if (reset) socket.resetAndDestroy();
      else setTimeout(() => socket.destroy(), 100);
    });
    socket.on('error', () => {});
    socket.on('close', () => done());
  });
}

describe('用指令列啟動的探針', { skip: noDockviewInstalled() }, () => {
  test('壞的升級網址、被拒絕的升級加連線重設：探針照樣活著，輸出沒有路徑與堆疊', async () => {
    const probe = await startCli();
    try {
      const upgrade = 'Host: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\r\n';
      await rawSend(probe.port, `GET // HTTP/1.1\r\n${upgrade}`);
      await rawSend(probe.port, `GET //x:made-up-text HTTP/1.1\r\n${upgrade}`);
      for (let i = 0; i < 5; i += 1) await rawSend(probe.port, `GET /nope HTTP/1.1\r\n${upgrade}`, { reset: true });
      await new Promise((done) => setTimeout(done, 200));
      const page = await request(probe.port, { path: '/', headers: { host: '127.0.0.1' } });
      assert.equal(page.status, 200);
      assert.equal(probe.child.exitCode, null);
      const text = probe.output();
      assert.equal(text.includes(REPO), false, text);
      assert.equal(text.includes('made-up-text'), false, text);
      assert.doesNotMatch(text, /\n\s+at |file:\/\//);
    } finally {
      probe.child.kill();
    }
  });

  test('啟動訊息叫人用 serve.mjs 接上 Tailscale，不給會印網址的 tailscale 指令', async () => {
    const probe = await startCli();
    try {
      assert.ok(await waitFor(() => probe.output().includes('serve.mjs off')), probe.output());
      assert.match(probe.output(), new RegExp(`serve\\.mjs on --port ${probe.port}`));
      assert.doesNotMatch(probe.output(), /tailscale serve/);
    } finally {
      probe.child.kill();
    }
  });

  test('埠已經有人用：只印錯誤代碼，沒有路徑', async () => {
    const holder = http.createServer();
    await new Promise((done) => holder.listen(0, '127.0.0.1', done));
    try {
      const result = spawnSync(process.execPath, [join(REPO, 'tools/probes/device/server.mjs'), '--port', String(holder.address().port)], { encoding: 'utf8', timeout: 10_000 });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /啟動失敗：錯誤代碼 EADDRINUSE/);
      assert.equal((result.stdout + result.stderr).includes(REPO), false);
    } finally {
      await new Promise((done) => holder.close(done));
    }
  });
});

// ── 探針頁的程式（page/app.mjs）：假的 DOM、時鐘與網路，跑真的程式 ──────

/** 開一次探針頁。回傳操作頁面的幾個函式與送出的結果；ua 是瀏覽器自稱的字串。 */
async function openPage({ ua = 'iPhone Version/27', beforeReply = () => {} } = {}) {
  const element = () => {
    const listeners = {};
    return {
      textContent: '', hidden: false, checked: false, value: '', options: [], listeners,
      addEventListener: (type, fn) => { listeners[type] = fn; },
    };
  };
  const elements = {};
  const $ = (id) => (elements[id] ??= element());
  const reports = [];
  const sockets = [];
  const frames = [];
  let now = 0;
  let moved = () => {};
  const window = { addEventListener() {}, matchMedia: () => ({ matches: true }), PushManager: class {}, Notification: class {} };
  const context = vm.createContext({
    window, navigator: { userAgent: ua, maxTouchPoints: 5 }, location: { protocol: 'https:', host: 'probe.invalid' },
    document: { getElementById: $, addEventListener() {}, removeEventListener() {}, createElement: element, body: {} },
    localStorage: { getItem: () => null, setItem() {} },
    performance: { now: () => now }, requestAnimationFrame: (fn) => frames.push(fn), setTimeout: () => 0, clearTimeout() {},
    AbortController,
    WebSocket: Object.assign(class { constructor() { this.readyState = 1; sockets.push(this); } send(data) { this.last = data; } close() {} }, { OPEN: 1 }),
    fetch: async (path, options) => {
      if (path === '/api/big') return { body: { getReader: () => ({ read: async () => ({ done: false, value: { length: 1024 * 1024 } }) }) } };
      assert.equal(path, '/api/report');
      const body = JSON.parse(options.body);
      reports.push(body);
      await beforeReply(reports.length);
      return { ok: true, json: async () => ({ rejected: checkReport(body).rejected }) };
    },
    loadDockview: async () => ({ themeLight: {}, createDockview: () => ({ addPanel() {}, onDidMovePanel: (fn) => { moved = fn; } }) }),
  });
  const source = readFileSync(join(REPO, 'tools/probes/device/page/app.mjs'), 'utf8');
  const load = "import('/vendor/dockview-core.mjs')";
  assert.ok(source.includes(load));
  vm.runInContext(`'use strict';${source.replace(load, 'loadDockview()')}`, context);
  await new Promise(setImmediate);
  assert.equal($('errors').textContent, '', '頁面沒有出錯');
  const click = (id) => $(id).listeners.click({});
  const runFrames = () => { while (frames.length) { now += 16; frames.shift()(now); } };
  return {
    reports, $,
    startIdle: () => click('idle-run'),
    runFrames,
    idle: () => { click('idle-run'); runFrames(); },
    press: () => { $('tap').listeners.pointerdown(); $('tap').listeners.pointerup({ type: 'pointerup', timeStamp: now }); },
    tap() { this.press(); runFrames(); },
    startWs: () => { click('ws-run'); sockets.at(-1).onopen(); },
    finishWs: (socket = sockets.at(-1)) => { for (let i = 0; i < 20; i += 1) socket.onmessage({ data: socket.last }); },
    lastSocket: () => sockets.at(-1),
    big: () => click('big-run'),
    drag: () => moved(),
    lowPower: (on) => { $('low-power').checked = on; $('low-power').listeners.change(); },
    pickOs: (value) => { $('os-major').value = String(value); $('os-major').listeners.change(); },
    send: async () => { await click('report'); return reports.at(-1); },
  };
}
/** 這一份結果裡有量到的段落。 */
const measured = (report) => ['idle', 'input', 'ws', 'big', 'dock', 'push'].filter((key) => report[key] !== null);

describe('探針頁：每一份結果只帶這次量的段落', () => {
  test('送過的段落不再送；之後重量的才送，頁面寫出這一份有哪些', async () => {
    const page = await openPage();
    page.idle();
    page.tap();
    page.startWs();
    page.finishWs();
    await page.big();
    const first = await page.send();
    assert.deepEqual(measured(first), ['idle', 'input', 'ws', 'big', 'dock']);
    assert.deepEqual(checkReport(first).rejected, []);
    assert.match(page.$('report-out').textContent, /這一份有：閒著的畫面、點按、WebSocket、大下載、面板拖拉。/);

    page.drag();
    const second = await page.send();
    assert.deepEqual(measured(second), ['dock']);
    assert.deepEqual(second.dock, { moves: 1 });
    assert.deepEqual(checkReport(second), { report: second, rejected: [] }, '沒重量的段落送 null，伺服器照收');

    assert.deepEqual(measured(await page.send()), []);
    assert.match(page.$('report-out').textContent, /沒有新量到的數字/);
  });

  test('切換低耗電：連線那一段的數字也清掉，低耗電那一份只有重量的', async () => {
    const page = await openPage();
    page.idle();
    page.startWs();
    page.finishWs();
    await page.big();
    page.lowPower(true);
    assert.equal(page.$('ws-out').textContent + page.$('big-out').textContent, '');
    page.idle();
    page.tap();
    const report = await page.send();
    assert.equal(report.lowPower, true);
    assert.deepEqual(measured(report), ['idle', 'input', 'dock']);
  });

  test('點按與拖拉送過就從頭累計：下一份只有新的次數', async () => {
    const page = await openPage();
    for (let i = 0; i < 3; i += 1) { page.tap(); page.drag(); }
    const first = await page.send();
    assert.deepEqual([first.input.normal.taps, first.dock.moves], [3, 3]);
    assert.equal(page.$('tap-count').textContent, '0');
    page.tap();
    page.drag();
    const second = await page.send();
    assert.deepEqual([second.input.normal.taps, second.dock.moves], [1, 1]);
  });

  test('送出的途中再按送出、又點按：只送一份，下一份不帶送過的樣本', async () => {
    let page;
    page = await openPage({ beforeReply: async (count) => { if (count === 1) { page.tap(); await page.send(); } } });
    page.tap();
    const first = await page.send();
    assert.equal(page.reports.length, 1);
    assert.equal(first.input.normal.taps, 1);
    assert.equal(page.$('tap-count').textContent, '0');
    page.tap();
    assert.equal((await page.send()).input.normal.taps, 1);
    assert.equal(page.reports.length, 2);
  });

  test('送的那一份沒有點按時，送出途中的點按留到下一份', async () => {
    let page;
    page = await openPage({ beforeReply: (count) => { if (count === 1) page.tap(); } });
    assert.equal((await page.send()).input, null);
    assert.equal((await page.send()).input.normal.taps, 1);
  });

  test('送不出去：數字與點按都留著，再按一次是整份', async () => {
    const page = await openPage({ beforeReply: (count) => { if (count === 1) throw new TypeError('斷線'); } });
    page.tap();
    page.drag();
    const first = await page.send();
    assert.match(page.$('report-out').textContent, /出錯了（TypeError）/);
    assert.deepEqual(measured(await page.send()), measured(first));
    assert.deepEqual([page.reports[1].input, page.reports[1].dock], [first.input, first.dock]);
  });

  test('點按還在等畫面時切換低耗電：不會冒出一段全 0 的點按', async () => {
    const page = await openPage();
    page.press();
    page.lowPower(true);
    page.runFrames();
    assert.match(page.$('tap-out').textContent, /已切換成低耗電/);
    assert.equal((await page.send()).input, null);
  });

  test('切換後馬上重量：舊的那一次晚結束，不蓋掉新的結果', async () => {
    const page = await openPage();
    page.startWs();
    const old = page.lastSocket();
    page.lowPower(true);
    page.startWs();
    page.finishWs();
    page.finishWs(old);
    assert.match(page.$('ws-out').textContent, /收回 20 則/);
    assert.equal((await page.send()).ws.received, 20);
  });

  test('量到一半切換低耗電：那一次不算', async () => {
    const page = await openPage();
    page.startIdle();
    page.startWs();
    const big = page.big();
    page.lowPower(true);
    page.runFrames();
    page.finishWs();
    await big;
    for (const id of ['idle-out', 'ws-out', 'big-out']) assert.match(page.$(id).textContent, /切換了低耗電模式，這次不算/, id);
    assert.deepEqual(measured(await page.send()), ['dock']);
  });

  test('iOS 的版本還沒選：數字留著，選好再送一次是整份', async () => {
    const page = await openPage({ ua: 'iPhone' });
    page.idle();
    const first = await page.send();
    assert.equal(first.osMajor, null);
    assert.match(page.$('report-out').textContent, /版本還沒選/);
    page.pickOs(27);
    const second = await page.send();
    assert.deepEqual([second.osMajor, second.osSource], [27, 'user']);
    assert.deepEqual(second.idle, first.idle);
    assert.deepEqual(measured(await page.send()), []);
  });

  test('送的途中又量到的，留到下一份', async () => {
    let page;
    page = await openPage({ beforeReply: (count) => { if (count === 1) page.drag(); } });
    page.idle();
    assert.deepEqual((await page.send()).dock, { moves: 0 });
    const second = await page.send();
    assert.deepEqual(measured(second), ['dock']);
    assert.deepEqual(second.dock, { moves: 1 });
  });
});

// ── 和產品同一份 dockview-core（要 pnpm install） ──────────────────────

const installed = existsSync(join(REPO, 'apps/web/node_modules/dockview-core/package.json'));
const noDockview = installed ? undefined : '沒裝套件（pnpm install --frozen-lockfile）';
test('dockview-core：讀到的是 apps/web 鎖定的版本，CSS 從同一份套件抽出來', { skip: noDockview }, () => {
  const dockview = loadDockview();
  assert.equal(dockview.version, JSON.parse(readFileSync(join(REPO, 'apps/web/package.json'), 'utf8')).dependencies['dockview-core']);
  assert.match(dockview.css, /^\.dv-/);
  assert.ok(dockview.css.length > 10_000);
  assert.match(dockview.esm.toString('utf8', 0, 200), /dockview-core/);
});
if (noDockview && process.env.ISTOCK_REQUIRE_TOOLCHAIN === '1') test('這裡一定要裝好套件', () => assert.fail(noDockview));
