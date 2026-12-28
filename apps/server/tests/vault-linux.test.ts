// Linux 部署的保管處（docs/tasks/linux-host.md 第 1 段的 1a）：檔被改過、鑰匙不見、權限不對時各自拒絕，說得出原因、不動原檔。
// 存了讀得回這些和 Windows 共用的在 vault.test.ts。這一份只在 Linux 跑；系統管理員與一般帳號都要過。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { currentPlatform } from '../src/platform/index.ts';
import { createFileVault } from '../src/platform/linux/vault.ts';
import type { Vault } from '../src/vault/vault.ts';
import { tempDir } from './harness.ts';

const onLinux = currentPlatform().name === 'linux';
const only = { skip: onLinux ? false : '只在 Linux 跑' };
const ONE = 'fake-credential-one-Rk7Vq2Lm';
const TWO = 'fake-credential-two-9Xw3Tz8P';

function setup(t: TestContext) {
  const dir = tempDir(t);
  const data = join(dir, 'data');
  const keys = join(dir, 'key');
  for (const d of [data, keys]) fs.mkdirSync(d, { mode: 0o700 });
  const file = join(data, 'vault.json');
  const keyFile = join(keys, 'vault.key');
  /** log 的每一行，連欄位。 */
  const events: unknown[][] = [];
  const log = { info: (...line: unknown[]) => { events.push(line); }, warn: (...line: unknown[]) => { events.push(line); } };
  return { dir, data, keys, file, keyFile, events, open: () => createFileVault({ file, keyFile, log }) };
}

/** 存了兩個值的保管處。 */
async function filled(t: TestContext) {
  const s = setup(t);
  const vault = s.open();
  await vault.load();
  await vault.set('a.key', ONE);
  await vault.set('b.key', TWO);
  assert.deepEqual(s.events, [['vault.key-created']], '存的時候不寫 log');
  return { ...s, vault };
}

/** 資料夾底下每一個檔、捷徑與資料夾的樣子（內容、權限、擁有者）：拒絕前後要一模一樣。 */
function snapshot(dir: string): unknown {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
    const path = join(e.parentPath, e.name);
    const stat = fs.lstatSync(path);
    return [path, stat.mode, stat.uid, stat.ino, e.isFile() ? fs.readFileSync(path, 'base64') : e.isSymbolicLink() ? fs.readlinkSync(path) : ''];
  }).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
}

/** 打不開：代碼對、文字裡沒有值與路徑、之後不准存、檔都沒動。 */
async function refuses(s: Pick<ReturnType<typeof setup>, 'dir' | 'open'>, code: string, message?: RegExp) {
  const before = snapshot(s.dir);
  const vault = s.open();
  await assert.rejects(vault.load(), (error: Error & { code?: string; cause?: unknown }) => {
    assert.equal(error.code, code, error.message);
    if (message) assert.match(error.message, message);
    for (const secret of [ONE, TWO, s.dir, 'vault.json', 'vault.key', '/']) assert.ok(!error.message.includes(secret), error.message);
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.deepEqual([vault.names(), vault.values(), vault.get('a.key')], [[], [], undefined]);
  await assert.rejects(vault.set('c.key', 'three'), /還沒打開/);
  assert.deepEqual(snapshot(s.dir), before);
}

const NEW = 'new-value-5Hn2';

/** 不准存：代碼或文字對、文字裡沒有新的值、舊的值與路徑、log 沒有多一行；手上的值照舊，檔都沒動。 */
async function refusesSave(s: Pick<ReturnType<typeof setup>, 'dir' | 'events'>, vault: Vault, expected: string | RegExp, name = 'a.key', value = NEW) {
  const before = snapshot(s.dir);
  const held = [vault.names(), vault.values()];
  const lines = s.events.length;
  await assert.rejects(vault.set(name, value), (error: Error & { code?: string; cause?: unknown }) => {
    if (typeof expected === 'string') assert.equal(error.code, expected, error.message);
    else assert.match(error.message, expected);
    for (const secret of [value, ONE, TWO, s.dir, '/']) assert.ok(!error.message.includes(secret), error.message);
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.deepEqual([vault.names(), vault.values()], held);
  assert.equal(s.events.length, lines);
  assert.deepEqual(snapshot(s.dir), before);
}

const entriesOf = (file: string) => (JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Record<string, string> }).entries;
const writeEntries = (file: string, entries: Record<string, string>, format: unknown = 1) => fs.writeFileSync(file, JSON.stringify({ format, entries }));

test('第一次啟動產生 32 個位元組的鑰匙；沒打開之前不准存', only, async (t) => {
  const s = setup(t);
  await refusesSave(s, s.open(), /還沒打開/);
  assert.deepEqual(fs.readdirSync(s.keys), []);
  const vault = s.open();
  await vault.load();
  assert.deepEqual(s.events, [['vault.key-created']], '沒有別的欄位');
  assert.deepEqual([fs.readdirSync(s.keys), fs.readdirSync(s.data)], [['vault.key'], []]);
  const key = fs.readFileSync(s.keyFile);
  assert.equal(key.length, 32);
  assert.equal(fs.statSync(s.keyFile).mode & 0o777, 0o600);
  const other = setup(t);
  await other.open().load();
  assert.notDeepEqual(fs.readFileSync(other.keyFile), key);
});

test('鑰匙在、加密的檔不在：當成空的、log 有一行、鑰匙不換', only, async (t) => {
  const s = await filled(t);
  const key = fs.readFileSync(s.keyFile);
  fs.rmSync(s.file);
  s.events.length = 0;
  const vault = s.open();
  await vault.load();
  assert.deepEqual(vault.names(), []);
  assert.deepEqual(s.events, [['vault.file-missing', { detail: '鑰匙檔在，保管處的檔不在：當成空的' }]]);
  assert.deepEqual(fs.readFileSync(s.keyFile), key);
  await vault.set('a.key', ONE);
  s.events.length = 0;
  const again = s.open();
  await again.load();
  assert.equal(again.get('a.key'), ONE);
  assert.deepEqual(s.events, []);
});

test('同一個值存兩次，密文整段不同（每次都是新的 nonce）；沒改到的那個值原封不動', only, async (t) => {
  const s = await filled(t);
  const nonces = new Set<string>();
  const other = entriesOf(s.file)['b.key'];
  for (let i = 0; i < 20; i++) {
    await s.vault.set('a.key', ONE);
    const sealed = Buffer.from(entriesOf(s.file)['a.key']!, 'base64');
    assert.equal(sealed.length, 12 + ONE.length + 16);
    nonces.add(sealed.subarray(0, 12).toString('hex'));
  }
  assert.equal(nonces.size, 20);
  // 12 個位元組每一個都是隨機的：20 次都一樣的機率趨近於零。
  for (let i = 0; i < 12; i++) assert.ok(new Set([...nonces].map((n) => n.slice(i * 2, i * 2 + 2))).size > 1, `第 ${i} 個位元組`);
  assert.equal(entriesOf(s.file)['b.key'], other);
  assert.equal(s.events.length, 1, '存的時候不寫 log');
});

test('用另外寫的解密照格式解得開：AES-256-GCM，格式版本與名稱在驗證裡', only, async (t) => {
  const s = await filled(t);
  const { createDecipheriv } = await import('node:crypto');
  const sealed = Buffer.from(entriesOf(s.file)['b.key']!, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', fs.readFileSync(s.keyFile), sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from('["istock-vault",1,"b.key"]'));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  assert.equal(Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()]).toString(), TWO);
});

test('加密的檔任何一個位元被改、少一截、多一點、空的：都拒絕', only, async (t) => {
  const s = await filled(t);
  const good = fs.readFileSync(s.file);
  const codes = new Set<string>();
  const opens = async (raw: Buffer) => {
    fs.writeFileSync(s.file, raw);
    const vault = s.open();
    try { await vault.load(); return true; } catch (error) { codes.add((error as { code: string }).code); return false; }
  };
  for (let i = 0; i < good.length * 8; i++) {
    const bad = Buffer.from(good);
    bad[i >> 3]! ^= 1 << (i & 7);
    assert.equal(await opens(bad), false, `第 ${i} 個位元`);
  }
  for (const bad of [good.subarray(0, -1), Buffer.alloc(0), Buffer.concat([good, Buffer.from('\n')]), Buffer.from('null'), Buffer.from('{"format":1}'), Buffer.from('{"format":1,"entries":null}')]) assert.equal(await opens(bad), false);
  assert.deepEqual([...codes].sort(), ['VAULT_FORMAT_UNKNOWN', 'VAULT_TAMPERED']);
  assert.equal(await opens(good), true);
});

test('兩個值對調、nonce 對調、改名、太短的值、不認得的格式版本、不合格的名稱：拒絕，說得出是哪一種', only, async (t) => {
  const s = await filled(t);
  const { 'a.key': a, 'b.key': b } = entriesOf(s.file) as { 'a.key': string; 'b.key': string };
  const parts = (text: string) => { const raw = Buffer.from(text, 'base64'); return [raw.subarray(0, 12), raw.subarray(12)] as const; };
  const join64 = (...list: Buffer[]) => Buffer.concat(list).toString('base64');

  writeEntries(s.file, { 'a.key': b, 'b.key': a });
  await refuses(s, 'VAULT_TAMPERED', /a\.key 解不開/);
  writeEntries(s.file, { 'a.key': join64(parts(b)[0], parts(a)[1]), 'b.key': join64(parts(a)[0], parts(b)[1]) });
  await refuses(s, 'VAULT_TAMPERED', /a\.key 解不開/);
  writeEntries(s.file, { 'a.key': a, 'c.key': b });
  await refuses(s, 'VAULT_TAMPERED', /c\.key 解不開/);
  for (const short of ['', Buffer.alloc(12).toString('base64'), Buffer.alloc(27).toString('base64')]) {
    writeEntries(s.file, { 'a.key': a, 'b.key': short });
    await refuses(s, 'VAULT_TAMPERED', /b\.key 解不開/);
  }
  for (const format of [0, 2]) {
    writeEntries(s.file, { 'a.key': a, 'b.key': b }, format);
    await refuses(s, 'VAULT_FORMAT_UNKNOWN');
  }
  for (const format of ['1', null]) {
    writeEntries(s.file, { 'a.key': a, 'b.key': b }, format);
    await refuses(s, 'VAULT_TAMPERED');
  }
  fs.writeFileSync(s.file, JSON.stringify({ format: 1, entries: { 'a.key': a, 'b.key': 5 } }));
  await refuses(s, 'VAULT_TAMPERED', /看不懂/);
  // 名稱不合格的不能靜靜丟掉：下次存檔就不見了。
  writeEntries(s.file, { 'A.key': a, 'b.key': b });
  await refuses(s, 'VAULT_TAMPERED', /看不懂/);
  writeEntries(s.file, { 'a.key': a, 'b.key': b });
  await s.open().load();
});

test('鑰匙檔不見、長度不對、換成另一把：拒絕，不重新產生', only, async (t) => {
  const s = await filled(t);
  const key = fs.readFileSync(s.keyFile);
  fs.rmSync(s.keyFile);
  await refuses(s, 'VAULT_KEY_MISSING');
  assert.equal(fs.existsSync(s.keyFile), false);
  for (const bad of [Buffer.alloc(0), key.subarray(1), Buffer.concat([key, Buffer.alloc(1)])]) {
    fs.writeFileSync(s.keyFile, bad, { mode: 0o600 });
    await refuses(s, 'VAULT_KEY_INVALID');
  }
  fs.writeFileSync(s.keyFile, Buffer.alloc(32, 7));
  await refuses(s, 'VAULT_TAMPERED', /不是原本那一把/);
  fs.writeFileSync(s.keyFile, key);
  await s.open().load();
});

test('加密的檔、鑰匙檔與它們的資料夾：權限太寬或太窄、是捷徑、不是一般檔案、資料夾不見，都拒絕', only, async (t) => {
  const s = await filled(t);
  for (const path of [s.file, s.keyFile]) {
    for (const mode of [0o640, 0o604, 0o602, 0o700, 0o400]) {
      fs.chmodSync(path, mode);
      // 0400 自己讀得到，只是和寫進去時不一樣。
      await refuses(s, 'VAULT_PERMISSION', /權限是/);
    }
    fs.chmodSync(path, 0o600);
    const real = `${path}.real`;
    fs.renameSync(path, real);
    fs.symlinkSync(real, path);
    await refuses(s, 'VAULT_PERMISSION', /捷徑/);
    fs.rmSync(path);
    fs.symlinkSync(`${path}.nowhere`, path); // 斷掉的捷徑不能當成「檔不在」
    await refuses(s, 'VAULT_PERMISSION', /捷徑/);
    fs.rmSync(path);
    fs.mkdirSync(path, { mode: 0o700 });
    await refuses(s, 'VAULT_PERMISSION', /不是一般的檔案/);
    fs.rmdirSync(path);
    execFileSync('mkfifo', ['-m', '600', path]); // 具名管道：不能卡在打開
    await refuses(s, 'VAULT_PERMISSION', /不是一般的檔案/);
    fs.rmSync(path);
    fs.renameSync(real, path);
  }
  for (const dir of [s.data, s.keys]) {
    for (const mode of [0o750, 0o701, 0o722]) {
      fs.chmodSync(dir, mode);
      await refuses(s, 'VAULT_PERMISSION', /資料夾的權限是/);
    }
    fs.chmodSync(dir, 0o700);
    const real = `${dir}.real`;
    fs.renameSync(dir, real);
    await refuses(s, 'VAULT_IO', /資料夾讀寫失敗（ENOENT）/);
    fs.symlinkSync(real, dir);
    await refuses(s, 'VAULT_PERMISSION', /資料夾是捷徑/);
    fs.rmSync(dir);
    fs.writeFileSync(dir, '', { mode: 0o700 });
    await refuses(s, 'VAULT_PERMISSION', /不是資料夾/);
    fs.rmSync(dir);
    fs.renameSync(real, dir);
  }
  await s.open().load();
});

test('作業系統說沒有權限：拒絕，不帶路徑（系統管理員碰不到，所以用換掉的 openSync）', only, async (t) => {
  const s = await filled(t);
  const restore = swap('openSync', () => (path) => { throw Object.assign(new Error(`EACCES: permission denied, open '${String(path)}'`), { code: 'EACCES' }); });
  try {
    await assert.rejects(s.open().load(), (error: Error & { code: string }) => error.code === 'VAULT_PERMISSION' && /沒有權限（EACCES）/.test(error.message) && !error.message.includes('/'));
  } finally { restore(); }
});

test('擁有者不是自己：加密的檔、鑰匙檔、兩個資料夾，任何一個不對就拒絕', only, async (t) => {
  const s = await filled(t);
  // 一般帳號不能把檔改成別人的，所以換成「伺服器的帳號」不對：第 n 次問帳號時回別的編號，一次只錯一處。
  const posix = process as unknown as { geteuid(): number }; // 型別上只有 POSIX 才有
  const real = posix.geteuid();
  let asked = 0;
  const ids = t.mock.method(posix, 'geteuid', () => { asked++; return real; });
  await s.open().load();
  assert.ok(asked >= 4, '兩個檔、兩個資料夾各查一次（之後清暫存檔再查一次，那一次不對不影響）');
  const seen = new Set<string>();
  for (let n = 1; n <= 4; n++) {
    asked = 0;
    ids.mock.mockImplementation(() => (++asked === n ? real + 1 : real));
    await assert.rejects(s.open().load(), (error: Error & { code: string }) => { seen.add(error.message); return error.code === 'VAULT_PERMISSION'; });
  }
  ids.mock.restore();
  assert.deepEqual([...seen].sort(), ['保管處的檔所在的資料夾的擁有者不是伺服器的帳號', '保管處的檔的擁有者不是伺服器的帳號', '鑰匙檔所在的資料夾的擁有者不是伺服器的帳號', '鑰匙檔的擁有者不是伺服器的帳號'].sort());
});

test('擁有者不是自己（真的改擁有者，要系統管理員）', { skip: onLinux && process.geteuid!() === 0 ? false : '要用系統管理員在 Linux 跑' }, async (t) => {
  const s = await filled(t);
  for (const path of [s.file, s.keyFile, s.data, s.keys]) {
    fs.chownSync(path, 65534, 65534);
    await refuses(s, 'VAULT_PERMISSION', /擁有者不是/);
    fs.chownSync(path, 0, 0);
  }
  await s.open().load();
});

/** 換掉 node:fs 的一個函式；產品程式用的具名引用也跟著換。回傳換回來的函式。 */
type SyncName = 'openSync' | 'fchmodSync' | 'writeFileSync' | 'fsyncSync' | 'renameSync' | 'fstatSync' | 'linkSync' | 'unlinkSync';
const mutableFs = createRequire(import.meta.url)('node:fs') as typeof fs;
function swap(name: SyncName, make: (real: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown): () => void {
  const real = mutableFs[name];
  const put = (value: unknown) => { (mutableFs as unknown as Record<string, unknown>)[name] = value; syncBuiltinESMExports(); };
  put(make(real as (...args: unknown[]) => unknown));
  return () => put(real);
}

test('檢查完、讀之前檔被換掉：讀到的還是檢查過的那一個', only, async (t) => {
  const s = await filled(t);
  let swapped = 0;
  const restore = swap('fstatSync', (real) => (...args) => {
    const stat = real(...args) as fs.Stats;
    if (stat.isFile()) {
      const path = stat.ino === fs.statSync(s.file).ino ? s.file : s.keyFile;
      fs.renameSync(path, `${path}.checked`);
      fs.writeFileSync(path, 'someone else', { mode: 0o666 });
      swapped++;
    }
    return stat;
  });
  const vault = s.open();
  try { await vault.load(); } finally { restore(); }
  assert.equal(swapped, 2);
  assert.equal(vault.get('a.key'), ONE);
});

test('檢查完資料夾之後，資料夾被換掉：用的還是檢查過的那一個', only, async (t) => {
  const s = await filled(t);
  let swapped = 0;
  const restore = swap('fstatSync', (real) => (...args) => {
    const stat = real(...args) as fs.Stats;
    if (stat.isDirectory() && !fs.existsSync(`${stat.ino === fs.statSync(s.data).ino ? s.data : s.keys}.checked`)) {
      const dir = stat.ino === fs.statSync(s.data).ino ? s.data : s.keys;
      fs.renameSync(dir, `${dir}.checked`);
      fs.mkdirSync(dir, { mode: 0o700 });
      swapped++;
    }
    return stat;
  });
  const vault = s.open();
  try { await vault.load(); } finally { restore(); }
  assert.equal(swapped, 2);
  assert.equal(vault.get('b.key'), TWO);

  // 寫也一樣：檢查完、寫之前資料夾被搬走，暫存檔和換上去的都在檢查過的那一個裡。
  const w = await filled(t);
  let checks = 0;
  const restoreWrite = swap('fstatSync', (real) => (...args) => {
    const stat = real(...args) as fs.Stats;
    // 存的時候資料夾查三次：鑰匙的、讀加密的檔、寫加密的檔。
    if (stat.isDirectory() && ++checks === 3) fs.renameSync(w.data, `${w.data}.checked`);
    return stat;
  });
  try { await w.vault.set('a.key', NEW); } finally { restoreWrite(); }
  assert.equal(checks, 3);
  assert.equal(fs.existsSync(w.data), false);
  fs.renameSync(`${w.data}.checked`, w.data);
  const reopened = w.open();
  await reopened.load();
  assert.equal(reopened.get('a.key'), NEW);
});

test('寫到一半失敗（每一步各試一次）：原檔不變、記憶體裡還是舊的值、錯誤不帶路徑，之後再存就好', only, async (t) => {
  const s = await filled(t);
  const before = fs.readFileSync(s.file);
  for (const name of ['fchmodSync', 'writeFileSync', 'fsyncSync', 'renameSync'] as const) {
    let calls = 0;
    const restore = swap(name, () => () => {
      calls++;
      throw Object.assign(new Error(`ENOSPC: no space left on device, '${s.file}'`), { code: 'ENOSPC' });
    });
    try {
      await refusesSave(s, s.vault, /^保管處的檔讀寫失敗（ENOSPC）$/);
    } finally { restore(); }
    assert.equal(calls, 1, name);
    assert.equal(s.vault.get('a.key'), ONE);
    assert.deepEqual(fs.readFileSync(s.file), before, name);
    assert.deepEqual(fs.readdirSync(s.data), ['vault.json'], '沒有留下暫存檔');
    // 回報失敗的值不能跟著下一次存別的名稱寫進去。
    const next = await filled(t);
    const restoreNext = swap(name, () => () => { throw Object.assign(new Error('x'), { code: 'ENOSPC' }); });
    try { await assert.rejects(next.vault.set('a.key', NEW), { code: 'VAULT_IO' }); } finally { restoreNext(); }
    await next.vault.set('c.key', 'three');
    const reopened = next.open();
    await reopened.load();
    assert.deepEqual([reopened.get('a.key'), reopened.get('b.key'), reopened.get('c.key')], [ONE, TWO, 'three'], name);
  }
  // 上次斷電留下的暫存檔（內容、權限、捷徑都不管它）：不影響讀，下一次存的時候換掉，也不會寫到捷徑指的地方。
  const outside = join(s.dir, 'outside');
  fs.writeFileSync(outside, 'untouched');
  fs.symlinkSync(outside, `${s.file}.tmp`);
  const vault = s.open();
  await vault.load();
  await vault.set('a.key', NEW);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
  assert.deepEqual(fs.readdirSync(s.data), ['vault.json']);
  // 刪掉暫存檔之後、開新的之前，又冒出一個捷徑：不寫過去。
  const restore = swap('unlinkSync', (real) => (...args) => { try { return real(...args); } finally { fs.symlinkSync(outside, `${s.file}.tmp`); } });
  try { await assert.rejects(vault.set('a.key', 'third-value'), { code: 'VAULT_IO' }); } finally { restore(); }
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
  fs.rmSync(`${s.file}.tmp`);
  const again = s.open();
  await again.load();
  assert.deepEqual([again.get('a.key'), again.get('b.key')], [NEW, TWO]);
});

test('換上去之後才失敗（fsync 資料夾）：照樣回報錯誤，手上的和檔裡的都是新的值', only, async (t) => {
  const s = await filled(t);
  const restore = swap('fsyncSync', (real) => (...args) => {
    if (fs.fstatSync(args[0] as number).isDirectory()) throw Object.assign(new Error('x'), { code: 'EIO' });
    return real(...args);
  });
  try { await assert.rejects(s.vault.set('a.key', NEW), { code: 'VAULT_IO' }); } finally { restore(); }
  assert.equal(s.vault.get('a.key'), NEW);
  await s.vault.set('c.key', 'three');
  const again = s.open();
  await again.load();
  assert.deepEqual([again.get('a.key'), again.get('b.key'), again.get('c.key')], [NEW, TWO, 'three']);
});

test('打開之後檔被放回去、換掉、刪掉、權限變寬：不存，不蓋掉別人放的值；重新打開就好', only, async (t) => {
  const s = await filled(t);
  const full = fs.readFileSync(s.file);
  // 打開時檔不在（當成空的），之後有人把原檔放回去。
  fs.renameSync(s.file, `${s.file}.away`);
  const empty = s.open();
  await empty.load();
  fs.renameSync(`${s.file}.away`, s.file);
  await refusesSave(s, empty, 'VAULT_CHANGED', 'c.key');
  assert.deepEqual(fs.readFileSync(s.file), full);
  await empty.load();
  await empty.set('c.key', 'three');
  assert.deepEqual(empty.names(), ['a.key', 'b.key', 'c.key']);
  // 另一個實例手上的是舊的：拒存之後，手上的值還在（來源還要用，log 還要遮蔽）。
  await refusesSave(s, s.vault, 'VAULT_CHANGED');
  assert.equal(s.vault.get('a.key'), ONE);
  fs.chmodSync(s.file, 0o644);
  await refusesSave(s, empty, 'VAULT_PERMISSION');
  fs.rmSync(s.file);
  await refusesSave(s, empty, 'VAULT_CHANGED');
  assert.deepEqual(fs.readdirSync(s.data), []);
});

test('打開之後同一個名稱被換成一樣長的另一個值：不存（換金鑰時長度通常一樣）', only, async (t) => {
  const s = await filled(t);
  const other = s.open();
  await other.load();
  await other.set('a.key', ONE.replace('one', 'two'));
  await refusesSave(s, s.vault, 'VAULT_CHANGED');
});

test('兩個檔設在同一個資料夾，從捷徑或繞路進來也一樣：拒絕（鑰匙會被蓋掉或刪掉，也失去分開放的意思）', only, async (t) => {
  const s = await filled(t);
  fs.symlinkSync(s.dir, `${s.dir}.alias`);
  t.after(() => fs.rmSync(`${s.dir}.alias`));
  const log = { info() {}, warn() {} };
  for (const keyFile of [s.file, `${s.file}.tmp`, join(s.data, 'vault.key'), `${s.keys}/../data/vault.key`, `${s.dir}.alias/data/vault.key`]) {
    await refuses({ dir: s.dir, open: () => createFileVault({ file: s.file, keyFile, log }) }, 'VAULT_SAME_FOLDER');
  }
});

test('不成對的代理字元不收：讀回來會不一樣', only, async (t) => {
  const s = await filled(t);
  await refusesSave(s, s.vault, /^名稱或值的格式不對$/, 'a.key', 'x\ud800');
  await refusesSave(s, s.vault, /^名稱或值的格式不對$/, 'a.key', 'line\nbreak');
  await s.vault.set('a.key', '😀');
  assert.equal(s.vault.get('a.key'), '😀');
});

test('產生鑰匙時斷電多留的那一份鑰匙：打開成功之後清掉', only, async (t) => {
  const s = await filled(t);
  fs.linkSync(s.keyFile, `${s.keyFile}.tmp`);
  // 拒絕的時候不動任何檔，也不清。
  const good = fs.readFileSync(s.file);
  fs.writeFileSync(s.file, good.subarray(1));
  await refuses(s, 'VAULT_TAMPERED');
  fs.writeFileSync(s.file, good);
  await s.open().load();
  assert.deepEqual(fs.readdirSync(s.keys), ['vault.key']);
  // 清不掉（例如是資料夾）不影響打開。
  fs.mkdirSync(`${s.keyFile}.tmp`);
  const again = s.open();
  await again.load();
  assert.equal(again.get('a.key'), ONE);
});

test('不管成功還是拒絕，開過的檔都關掉', only, async (t) => {
  const s = await filled(t);
  const count = () => fs.readdirSync('/proc/self/fd').length;
  const before = count();
  for (let i = 0; i < 10; i++) { await s.open().load(); await s.vault.set('a.key', ONE); }
  fs.chmodSync(s.file, 0o644);
  for (let i = 0; i < 10; i++) await assert.rejects(s.open().load());
  fs.chmodSync(s.data, 0o755);
  for (let i = 0; i < 10; i++) await assert.rejects(s.open().load());
  assert.ok(count() < before + 5, `${before} → ${count()}`);
});

test('寫檔的順序：暫存檔先 fsync 才換上去，最後 fsync 資料夾；鑰匙也一樣，而且不蓋掉已經在的鑰匙', only, async (t) => {
  const s = setup(t);
  const steps: string[] = [];
  const restores = (['fsyncSync', 'renameSync', 'linkSync'] as const).map((name) => swap(name, (real) => (...args) => {
    steps.push(name === 'fsyncSync' ? (fs.fstatSync(args[0] as number).isDirectory() ? 'fsync 資料夾' : 'fsync 檔') : name);
    return real(...args);
  }));
  const vault = s.open();
  try {
    await vault.load();
    assert.deepEqual(steps.splice(0), ['fsync 檔', 'linkSync', 'fsync 資料夾']);
    await vault.set('a.key', ONE);
    assert.deepEqual(steps.splice(0), ['fsync 檔', 'renameSync', 'fsync 資料夾']);
  } finally { for (const restore of restores) restore(); }

  // 看完「鑰匙不在」之後、寫進去之前，別的程序先放了一把：不蓋掉。
  const other = setup(t);
  const theirs = Buffer.alloc(32, 9);
  const restore = swap('linkSync', (real) => (...args) => { fs.writeFileSync(other.keyFile, theirs, { mode: 0o600 }); return real(...args); });
  try { await assert.rejects(other.open().load(), { code: 'VAULT_IO' }); } finally { restore(); }
  assert.deepEqual(fs.readFileSync(other.keyFile), theirs);
  assert.deepEqual(fs.readdirSync(other.keys), ['vault.key']);
});

test('打開之後鑰匙檔不見、被換掉、權限變寬：不存（存了下次也解不開），加密的檔不動', only, async (t) => {
  const s = await filled(t);
  const key = fs.readFileSync(s.keyFile);
  const refusesSet = (code: string) => refusesSave(s, s.vault, code);
  fs.chmodSync(s.keyFile, 0o644);
  await refusesSet('VAULT_PERMISSION');
  fs.rmSync(s.keyFile);
  await refusesSet('VAULT_KEY_MISSING');
  for (const at of [0, 31]) { // 頭尾各差一個位元
    const other = Buffer.from(key);
    other[at]! ^= 1;
    fs.writeFileSync(s.keyFile, other, { mode: 0o600 });
    await refusesSet('VAULT_KEY_INVALID');
  }
  fs.writeFileSync(s.keyFile, key);
  await s.vault.set('a.key', NEW);
});

test('umask 比較嚴或比較寬時，寫出來的檔都是 0600，剛開好的那一刻別人也讀不到', only, async (t) => {
  const early: number[] = [];
  const restore = swap('fchmodSync', (real) => (...args) => { early.push(fs.fstatSync(args[0] as number).mode & 0o077); return real(...args); });
  t.after(restore);
  for (const mask of [0o000, 0o277]) {
    const s = setup(t);
    const vault = s.open();
    const old = process.umask(mask);
    try { await vault.load(); await vault.set('a.key', ONE); } finally { process.umask(old); }
    for (const path of [s.file, s.keyFile]) assert.equal(fs.statSync(path).mode & 0o7777, 0o600);
    await s.open().load();
  }
  assert.deepEqual(early, [0, 0, 0, 0]);
});

test('重新打開失敗之後，舊的值不留在手上', only, async (t) => {
  const s = await filled(t);
  fs.rmSync(s.keyFile);
  await assert.rejects(s.vault.load(), { code: 'VAULT_KEY_MISSING' });
  assert.deepEqual([s.vault.names(), s.vault.values()], [[], []]);
  await assert.rejects(s.vault.set('a.key', ONE), /還沒打開/);
});
