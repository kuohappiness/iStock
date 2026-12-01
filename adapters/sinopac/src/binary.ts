// 拿到固定版本的 `shioaji` 程式（docs/tasks/skeleton.md 6a 第 4 點、6-5）：
// - 下載鎖定版本的 wheel，核對 wheel 的 SHA-256，解開裡面那一支程式，再核對程式的 SHA-256；兩個有一個對不上就拒絕使用。
// - 已經在資料夾裡的那一支，每次啟動前都重新核對（被換掉、壞掉的不用，重新下載）。
// - 先寫到暫存檔、核對過再改名，下載到一半中斷不會留下一支半截的程式。
// wheel 是 zip：只用 Node 內建的 zlib 解開需要的那一個檔（不另外加套件）。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { ShioajiPin } from './pins.ts';
import { currentPlatform } from './platform/index.ts';

export const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

export type BinaryResult = { ok: true; path: string } | { ok: false; reason: 'download' | 'wheelHash' | 'notInWheel' | 'binaryHash' };

/** 從 zip 裡拿出一個檔（只支援不壓縮與 deflate，wheel 就是這兩種）。找不到時回 undefined。 */
export function zipMember(zip: Uint8Array, name: string): Uint8Array | undefined {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // 中央目錄的結尾（EOCD）在檔尾 22 位元組之前，最多再加 65,535 位元組的註解。
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return undefined;
  const count = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (at + 46 > zip.length || view.getUint32(at, true) !== 0x02014b50) return undefined;
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const entry = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));
    if (entry === name) {
      if (view.getUint32(local, true) !== 0x04034b50) return undefined;
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = zip.subarray(start, start + compressed);
      if (method === 0) return data;
      if (method === 8) return new Uint8Array(inflateRawSync(data));
      return undefined;
    }
    at += 46 + nameLength + extraLength + commentLength;
  }
  return undefined;
}

export interface EnsureBinaryOptions {
  pin: ShioajiPin;
  /** 放程式的資料夾（程式資料夾裡；只有伺服器的帳號寫得進去）。 */
  dir: string;
  /** 下載 wheel；測試換成假的。 */
  download?: (url: string) => Promise<Uint8Array>;
}

const defaultDownload = async (url: string): Promise<Uint8Array> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

/** 資料夾裡已經有、而且雜湊對得上的那一支：回它的路徑；沒有或對不上時下載、核對、放進去。 */
export async function ensureBinary(options: EnsureBinaryOptions): Promise<BinaryResult> {
  const { pin, dir } = options;
  const path = join(dir, pin.fileName);
  if (verifyBinary(path, pin)) return { ok: true, path };
  let wheel: Uint8Array;
  try { wheel = await (options.download ?? defaultDownload)(pin.url); } catch { return { ok: false, reason: 'download' }; }
  if (sha256(wheel) !== pin.wheelSha256) return { ok: false, reason: 'wheelHash' };
  let binary: Uint8Array | undefined;
  try { binary = zipMember(wheel, pin.member); } catch { binary = undefined; }
  if (!binary) return { ok: false, reason: 'notInWheel' };
  if (sha256(binary) !== pin.binarySha256) return { ok: false, reason: 'binaryHash' };
  mkdirSync(dir, { recursive: true });
  const temp = `${path}.download`;
  rmSync(temp, { force: true });
  writeFileSync(temp, binary);
  currentPlatform().makeExecutable(temp);
  renameSync(temp, path);
  return verifyBinary(path, pin) ? { ok: true, path } : { ok: false, reason: 'binaryHash' };
}

/** 程式在、而且雜湊和鎖定的一樣（每次啟動前都核對：6-5）。 */
export function verifyBinary(path: string, pin: ShioajiPin): boolean {
  if (!existsSync(path)) return false;
  try { return sha256(readFileSync(path)) === pin.binarySha256; } catch { return false; }
}
