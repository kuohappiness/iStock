// 6-5 鎖定版本的 `shioaji` 程式：wheel 或程式的雜湊對不上時拒絕使用；資料夾裡被換掉的那一支重新下載。
// 用自編的小 wheel（zip，裡面一支假的「程式」）測，不下載真的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { ensureBinary, sha256, verifyBinary, zipMember } from '../src/binary.ts';
import { SHIOAJI_PINS, SHIOAJI_VERSION } from '../src/pins.ts';
import type { ShioajiPin } from '../src/pins.ts';

/** 做一個 zip（每個檔都用 deflate 壓）。 */
function makeZip(files: Record<string, Uint8Array>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const packed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const dir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(dir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, dir, eocd]));
}

const PROGRAM = new TextEncoder().encode('fake shioaji program '.repeat(100));
const WHEEL = makeZip({ 'x.dist-info/METADATA': new TextEncoder().encode('Name: x'), 'x.data/scripts/shioaji': PROGRAM });
const pin = (over: Partial<ShioajiPin> = {}): ShioajiPin => ({
  url: 'https://example.invalid/x.whl', wheelSha256: sha256(WHEEL), member: 'x.data/scripts/shioaji', binarySha256: sha256(PROGRAM), fileName: 'shioaji', ...over,
});

function tempDir(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-sinopac-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('鎖定的版本：每個平台的網址與 wheel 裡的路徑都是 SHIOAJI_VERSION 那一版（換版時沒有漏改）', () => {
  for (const [target, p] of Object.entries(SHIOAJI_PINS)) {
    assert.ok(p.url.includes(`/shioaji_cli-${SHIOAJI_VERSION}-py3-none-`), target);
    assert.ok(p.member.startsWith(`shioaji_cli-${SHIOAJI_VERSION}.data/scripts/`), target);
  }
});

test('zipMember 拿得出 deflate 壓過的檔，找不到的回 undefined', () => {
  assert.deepEqual(zipMember(WHEEL, 'x.data/scripts/shioaji'), PROGRAM);
  assert.equal(zipMember(WHEEL, 'nope'), undefined);
  assert.equal(zipMember(new Uint8Array(10), 'nope'), undefined);
});

test('6-5 雜湊都對：下載一次、解開、放進資料夾；第二次直接用資料夾裡的', async (t) => {
  const dir = tempDir(t);
  let downloads = 0;
  const download = async () => { downloads++; return WHEEL; };
  const first = await ensureBinary({ pin: pin(), dir, download });
  assert.deepEqual(first, { ok: true, path: join(dir, 'shioaji') });
  assert.deepEqual(new Uint8Array(readFileSync(join(dir, 'shioaji'))), PROGRAM);
  assert.equal((await ensureBinary({ pin: pin(), dir, download })).ok, true);
  assert.equal(downloads, 1);
});

test('6-5 wheel 的雜湊、程式的雜湊對不上，或 wheel 裡沒有那支程式、下載失敗：拒絕使用，資料夾裡不留東西', async (t) => {
  const cases: [Partial<ShioajiPin>, string, () => Promise<Uint8Array>][] = [
    [{ wheelSha256: '0'.repeat(64) }, 'wheelHash', async () => WHEEL],
    [{ binarySha256: '0'.repeat(64) }, 'binaryHash', async () => WHEEL],
    [{ member: 'x.data/scripts/other' }, 'notInWheel', async () => WHEEL],
    [{}, 'download', async () => { throw new Error('offline'); }],
  ];
  for (const [over, reason, download] of cases) {
    const dir = tempDir(t);
    assert.deepEqual(await ensureBinary({ pin: pin(over), dir, download }), { ok: false, reason });
    assert.equal(existsSync(join(dir, 'shioaji')), false, reason);
  }
});

test('6-5 資料夾裡那一支被換掉：核對不過、不用它，重新下載對的那一支', async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'shioaji'), 'tampered');
  assert.equal(verifyBinary(join(dir, 'shioaji'), pin()), false);
  const result = await ensureBinary({ pin: pin(), dir, download: async () => WHEEL });
  assert.equal(result.ok, true);
  assert.equal(verifyBinary(join(dir, 'shioaji'), pin()), true);
});
