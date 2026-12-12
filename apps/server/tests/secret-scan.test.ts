// check-secrets 的掃描（admin/secret-scan.ts）在 2026-12-12 改成一段一段比位元組之後的性質：
// 一段的大小有上限、緩衝區重複用、段與段之間讓出主執行緒、沒有換行的大檔照樣讀；永豐兩把的片段放在分段最壞的位置也找得到；
// 和逐段切字串的做法（PR #133 的比對器，照規則手寫在下面）結果一樣；跳過的資料夾照真正的位置比；使用者那邊次數不夠時先說、再慢慢送。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHUNK, createMatcher, scanPaths, variants } from '../src/admin/secret-scan.ts';
import { scanUserSide } from '../src/admin/user-scan.ts';
import { currentPlatform } from '../src/platform/index.ts';

// 每次隨機產生的假金鑰（44 個 base58 的字，和永豐的金鑰一樣長）。
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; // leak-ok: base58 的字母表，不是金鑰
const fake = (n: number) => [...randomBytes(n)].map((b) => B58[b % 58]).join('');
const API = fake(44); // leak-ok: 每次隨機產生的假金鑰（API 金鑰）
const SECRET = fake(44); // leak-ok: 每次隨機產生的假金鑰（secret key）
const OTHER = fake(40); // leak-ok: 每次隨機產生的假值（保管處其他的值）
const LONG256 = fake(256); // leak-ok: 同上，最長的一段
const matcher = () => createMatcher({ prefixed: [API], anywhere: [SECRET], whole: [OTHER] });
const pathKey = currentPlatform().pathKey;

function tempDirFor(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-scan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 第一個分段的位置：每次讀 CHUNK 個位元組。 */
const FIRST = CHUNK;

/** 永豐兩把的片段（PR #133 的規則）：API 金鑰的開頭 10 個字、兩把任何位置的 24 個字、base64 的 32 個字。 */
const fragments = () => {
  const out: string[] = [API.slice(0, 10)];
  for (const key of [API, SECRET]) {
    for (let i = 0; i + 24 <= key.length; i++) out.push(key.slice(i, i + 24));
    for (const b of variants(key).base64) for (let i = 0; i + 32 <= b.length; i++) out.push(b.slice(i, i + 32));
  }
  return out;
};

test('沒有換行的大檔（全部是像金鑰的字）一段一段讀：跨過分段的片段找得到，不算讀不到', async (t) => {
  const dir = tempDirFor(t);
  const size = 3 * CHUNK + 1000;
  const line = Buffer.from(fake(size), 'latin1');
  // 24 個字的片段跨過第一個分段：開頭在分段前 12 個位元組。
  line.write(SECRET.slice(5, 29), FIRST - 12, 'latin1');
  writeFileSync(join(dir, 'one-line.txt'), line);
  const match = matcher();
  const result = await scanPaths([dir], (chunk) => match.count(chunk));
  assert.equal(result.unread, 0);
  assert.equal(result.files, 1);
  assert.ok(result.found >= 1, '跨段的片段找得到（重疊造成的重複不扣）');
});

test('永豐兩把的每一個片段（原樣與 UTF-16）夾在二進位資料裡都找得到，沒有略過或抽樣；少一個字的不算', () => {
  const match = matcher();
  const all = fragments();
  for (const frag of all) {
    for (const wide of [false, true]) {
      // 前後是隨機的二進位資料，各隔一個不是像金鑰的字：片段不會和隨機的字連成更長的一段而剛好對上別的。
      const bytes = Buffer.concat([randomBytes(300), Buffer.from(' '), Buffer.from(frag, wide ? 'utf16le' : 'latin1'), Buffer.from(' '), randomBytes(300)]);
      assert.ok(match.count(bytes) >= 1, `${frag.length} 個字的片段${wide ? '（UTF-16）' : ''}`);
    }
  }
  assert.ok(all.length > 100, `片段共 ${all.length} 個`);
  const short = Buffer.concat([Buffer.from(' '), Buffer.from(SECRET.slice(3, 26), 'latin1'), Buffer.from(' ')]);
  assert.equal(match.count(short), 0);
  assert.equal(match.count(Buffer.from(` ${API.slice(0, 9)} `, 'latin1')), 0);
});

test('片段跨過第 1、2、3 個分段（最後一個有內容的位元組在分段後）也找得到，每一處只算一次', async (t) => {
  const dir = tempDirFor(t);
  const kinds: [string, string, boolean][] = [
    ['raw24', SECRET.slice(5, 29), false],
    ['raw10', API.slice(0, 10), false],
    ['wide24', SECRET.slice(11, 35), true],
    ['wide32', variants(SECRET).base64[0]!.slice(2, 34), true],
    // 最長的片段：保管處其他的值整段 256 個字，UTF-16 是 512 個位元組，等於段與段之間重疊的長度。
    ['wide256', LONG256, true],
  ];
  for (const [name, frag, wide] of kinds) {
    const file = randomBytes(3 * CHUNK + 2000);
    const bytes = Buffer.from(frag, wide ? 'utf16le' : 'latin1');
    for (const boundary of [CHUNK, 2 * CHUNK, 3 * CHUNK]) {
      // UTF-16 的最後一個位元組是 NUL：再往後 1 個位元組，讓最後一個有內容的位元組落在分段後。
      const at = boundary - bytes.length + (wide ? 2 : 1);
      file[at - 1] = 0x20;
      bytes.copy(file, at);
      file[at + bytes.length] = 0x20;
    }
    writeFileSync(join(dir, `${name}.bin`), file);
  }
  const match = createMatcher({ prefixed: [API], anywhere: [SECRET], whole: [OTHER, LONG256] });
  const result = await scanPaths([dir], (chunk) => match.count(chunk));
  assert.equal(result.unread, 0);
  assert.deepEqual(result.hits.map((h) => [h.path, h.count]).sort(), kinds.map(([name]) => [`${name}.bin`, 3]).sort());
});

test('一段的大小有上限、緩衝區重複用（記憶體不跟著檔案大小長）、段與段之間讓出主執行緒', async (t) => {
  const dir = tempDirFor(t);
  writeFileSync(join(dir, 'big.bin'), randomBytes(5 * CHUNK));
  writeFileSync(join(dir, 'small.bin'), randomBytes(100));
  const sizes: number[] = [];
  const buffers = new Set<ArrayBufferLike>();
  let ticks = 0;
  let done = false;
  const spin = () => { ticks++; if (!done) setImmediate(spin); };
  setImmediate(spin);
  const ticksAt: number[] = [];
  // 時鐘每看一次就過 10 毫秒：每次檢查都超過 5 毫秒，每段之後都讓。
  let clock = 0;
  await scanPaths([dir], (chunk) => { sizes.push(chunk.length); buffers.add(chunk.buffer); ticksAt.push(ticks); return 0; }, { now: () => (clock += 10) });
  // 時鐘不動：沒到 5 毫秒就不讓，同一個檔的段與段之間其他的工作跑不到。
  const frozen: number[] = [];
  await scanPaths([join(dir, 'big.bin')], () => { frozen.push(ticks); return 0; }, { now: () => 0 });
  done = true;
  assert.equal(new Set(frozen).size, 1, '沒到 5 毫秒不讓');
  assert.ok(sizes.length >= 6);
  assert.ok(sizes.every((n) => n <= CHUNK + 512), '每段最多 CHUNK 加重疊');
  assert.ok(CHUNK <= 1024 * 1024, '一段不超過 1 MB');
  assert.equal(buffers.size, 1, '所有的段都用同一塊緩衝區');
  for (let i = 1; i < ticksAt.length; i++) assert.ok(ticksAt[i]! > ticksAt[i - 1]!, '每兩段之間其他的工作有機會跑');
});

/** PR #133 的比對（逐段切字串，照規則手寫）：一段文字（latin1）裡有幾段像金鑰的字有片段；有 NUL 時取多的。 */
function reference(text: string): number {
  const needles = new Set<string>([API.slice(0, 10), OTHER]);
  for (const key of [API, SECRET]) {
    const { plain, base64 } = variants(key);
    for (const v of plain) for (let i = 0; i + 24 <= v.length; i++) needles.add(v.slice(i, i + 24));
    for (const v of base64) for (let i = 0; i + 32 <= v.length; i++) needles.add(v.slice(i, i + 32));
  }
  const count = (s: string) => [...s.matchAll(/[A-Za-z0-9+/=%_-]{10,}/g)].filter(([tok]) => [...needles].some((nd) => tok.includes(nd))).length;
  return text.includes('\0') ? Math.max(count(text), count(text.replaceAll('\0', ''))) : count(text);
}

test('隨機內容：一段一段比位元組的結果和逐段切字串的做法一樣（原樣、UTF-16、base64、網址編碼、混在二進位裡）', () => {
  const match = matcher();
  const pieces = () => {
    const key = [API, SECRET][randomInt(2)]!;
    const at = randomInt(key.length - 24);
    const kinds = [
      () => key.slice(at, at + 24 + randomInt(key.length - at - 23)),
      () => key.slice(at, at + 23),
      () => API.slice(0, 10),
      () => API.slice(0, 9),
      () => Buffer.from(`x:${key}`).toString('base64'),
      () => encodeURIComponent(`${key}/`),
      () => OTHER,
      () => OTHER.slice(1),
      () => fake(randomInt(40)),
      () => randomBytes(randomInt(30)).toString('latin1'),
      () => ' \n.:',
    ];
    return kinds[randomInt(kinds.length)]!();
  };
  for (let round = 0; round < 400; round++) {
    let text = '';
    while (text.length < 600) text += pieces();
    if (round % 3 === 0) text = Buffer.from(text, 'utf16le').toString('latin1');
    assert.equal(match.count(Buffer.from(text, 'latin1')), reference(text), `第 ${round} 輪`);
  }
});

test('跳過的資料夾照真正的位置比：從經過連結的上層走到錄行情的資料夾也認得出來，不再用其他的規則掃', async (t) => {
  const real = tempDirFor(t);
  const outside = tempDirFor(t);
  const link = join(outside, 'alias');
  symlinkSync(real, link, 'junction');
  const recordings = join(real, 'repo', '.local', 'recordings');
  mkdirSync(recordings, { recursive: true });
  writeFileSync(join(recordings, 'r.txt'), `x ${OTHER} y`);
  writeFileSync(join(real, 'repo', 'notes.txt'), `x ${OTHER} y`);
  const match = matcher();
  const viaLink = join(link, 'repo');
  const plain = await scanPaths([viaLink], (chunk) => match.count(chunk), { skip: (p) => p === recordings });
  assert.equal(plain.found, 2, '只比路徑字串時，從連結走過去認不出來（舊的做法）');
  const got = await scanPaths([viaLink], (chunk) => match.count(chunk), { skipDirs: [recordings], pathKey });
  assert.deepEqual({ found: got.found, unread: got.unread, files: got.files }, { found: 1, unread: 0, files: 1 });
  // 同一個資料夾當兩個位置給（一個經過連結）：只掃一次。
  const twice = await scanPaths([join(real, 'repo'), viaLink], (chunk) => match.count(chunk), { skipDirs: [recordings], pathKey });
  assert.deepEqual({ found: twice.found, files: twice.files }, { found: 1, files: 1 });
});

test('使用者那邊：指令歷史的位置用別的寫法（經過連結）指到 repo 時，repo 只掃一次、錄行情的資料夾照樣不掃', async (t) => {
  const real = tempDirFor(t);
  const outside = tempDirFor(t);
  symlinkSync(real, join(outside, 'alias'), 'junction');
  mkdirSync(join(real, 'repo', '.local', 'recordings'), { recursive: true });
  writeFileSync(join(real, 'repo', '.local', 'recordings', 'r.txt'), `x ${API} y`);
  writeFileSync(join(real, 'repo', 'notes.txt'), 'nothing here');
  const sent: string[] = [];
  const history = join(outside, 'alias', 'repo');
  const got = await scanUserSide(join(real, 'repo'), async (tokens) => { sent.push(...tokens); return []; }, { historyDirs: () => [history], commandLines: async () => ['node'], pathKey });
  assert.equal(got.files, 1);
  assert.ok(!sent.some((s) => s.includes(API.slice(0, 10))), '錄行情的資料夾的字段沒有送');
});

test('使用者那邊：拿不到錄行情的資料夾的真正位置（Windows 上服務帳號私有的資料夾是 EPERM）也照樣跳過，不算讀不到', async (t) => {
  const repo = tempDirFor(t);
  const recordings = join(repo, '.local', 'recordings');
  mkdirSync(recordings, { recursive: true });
  writeFileSync(join(recordings, 'r.txt'), `x ${API} y`);
  writeFileSync(join(repo, 'notes.txt'), 'nothing here');
  writeFileSync(join(repo, '.local', 'beside.txt'), 'nothing here either');
  // 換掉 realpathSync.native：錄行情的資料夾與它底下回 EPERM（雲端用 root 跑，改權限擋不住）。
  const original = fs.realpathSync.native;
  fs.realpathSync.native = ((path: string) => {
    if (String(path).startsWith(recordings)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return original(path);
  }) as typeof original;
  t.after(() => { fs.realpathSync.native = original; });
  const sent: string[] = [];
  const got = await scanUserSide(repo, async (tokens) => { sent.push(...tokens); return []; }, { historyDirs: () => [], commandLines: async () => ['node'], pathKey });
  assert.deepEqual({ files: got.files, unread: got.unread }, { files: 2, unread: 0 }, '只跳過錄行情的資料夾，它旁邊的檔照掃');
  assert.ok(!sent.some((s) => s.includes(API.slice(0, 10))), '錄行情的資料夾的字段沒有送');
});

test('保管處其他的值長短不一（不照長度給）：每一個都比得到，剛好等長的一段與前後多字的都算', () => {
  const values = [fake(40), fake(16), fake(28), fake(10)];
  const match = createMatcher({ prefixed: [API], anywhere: [SECRET], whole: values });
  for (const v of values) {
    assert.equal(match.count(Buffer.from(` ${v} `, 'latin1')), 1, `${v.length} 個字，剛好等長`);
    assert.equal(match.count(Buffer.from(` x${v}y `, 'latin1')), 1, `${v.length} 個字，前後多字`);
    assert.equal(match.count(Buffer.from(` ${v.slice(1)} `, 'latin1')), 0, `${v.length} 個字，少一個字`);
  }
});

test('使用者那邊的批數比伺服器剩的次數多：先說要幾批、要等多久，用完之後每批之間等一次回的時間', async (t) => {
  const repo = tempDirFor(t);
  // 三批：每批 4 萬字以內，1000 個字的字段 40 個一批。
  writeFileSync(join(repo, 'many.txt'), Array.from({ length: 100 }, () => fake(1000)).join('\n'));
  const asked: number[] = [];
  const waits: [number, number, number][] = [];
  const sleeps: number[] = [];
  const got = await scanUserSide(repo, async (tokens) => { asked.push(tokens.length); return []; }, { historyDirs: () => [], commandLines: async () => ['node'], pathKey }, {
    left: 1, refillMs: 60_000, onWait: (...args) => { waits.push(args); }, sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(got.unread, 0);
  assert.equal(asked.length, 3);
  assert.deepEqual(waits, [[3, 1, 2 * 62_000]]);
  assert.deepEqual(sleeps, [62_000, 62_000], '第一批用剩的那一次，後面兩批各等一次');
  const short: unknown[] = [];
  await scanUserSide(repo, async () => [], { historyDirs: () => [], commandLines: async () => ['node'], pathKey }, {
    left: 2, refillMs: 60_000, onWait: (...args) => { short.push(args); }, sleep: async (ms) => { short.push(ms); },
  });
  assert.deepEqual(short, [[3, 2, 62_000], 62_000], '只差一次也先說');
  const enough: number[] = [];
  await scanUserSide(repo, async () => [], { historyDirs: () => [], commandLines: async () => ['node'], pathKey }, {
    left: 3, refillMs: 60_000, onWait: () => { enough.push(1); }, sleep: async () => { enough.push(2); },
  });
  assert.deepEqual(enough, [], '夠的時候不說、不等');
});
