// check-secrets 的掃描（docs/tasks/skeleton.md 8-2）：在檔案與文字裡找保管處的金鑰。
// - 找的不只是整把金鑰：任何連續 WINDOW 個字的片段都算（`shioaji` 的標準錯誤會印出金鑰的前 10 個字，〈平台事實〉），
//   原樣、base64 與網址編碼三種寫法。
// - 服務那邊（伺服器的帳號）拿得到金鑰，直接比對片段。使用者的帳號那邊拿不到金鑰：伺服器只給「加鹽的雜湊」
//   （每次隨機的鹽，HMAC-SHA256），istock-admin 把文字裡每個片段用同一個鹽算過再比對，金鑰本身不離開服務。
//   雜湊只在管理通道裡傳，istock-admin 不印出來。
// - 「一處」是一段連續的、像金鑰的字（英數字與 + / = % _ -）裡有至少一個片段對得上。
import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** 片段的長度：比 `shioaji` 印出來的前 10 個字短就抓不到，所以就是 10。 */
export const WINDOW = 10;
const TOKEN = /[A-Za-z0-9+/=%_-]{10,}/g;
const CHUNK = 8 * 1024 * 1024;

/** 一把金鑰的幾種寫法：原樣、網址編碼、base64（三種對齊方式，去掉頭尾會受前後的字影響的部分）。 */
export function variants(secret: string): string[] {
  const out = new Set<string>([secret, encodeURIComponent(secret)]);
  const raw = Buffer.from(secret, 'utf8');
  // 金鑰在 base64 裡的位置可能從一組（3 個位元組、4 個字）的第 0、1、2 個位元組開始：前面補 shift 個位元組來編碼，
  // 和前面的字混在一起的第一組（shift > 0 時）、和後面的字混在一起的最後一組（沒剛好湊滿 3 個位元組時）不要。
  for (let shift = 0; shift < 3; shift++) {
    const b64 = Buffer.concat([Buffer.alloc(shift), raw]).toString('base64').replace(/=+$/, '');
    const head = shift > 0 ? 4 : 0;
    const tail = (shift + raw.length) % 3 === 0 ? 0 : 4;
    out.add(b64.slice(head, Math.max(head, b64.length - tail)));
  }
  return [...out].filter((v) => v.length >= WINDOW);
}

/** 每一個長度 WINDOW 的片段。 */
export function fragments(secrets: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const secret of secrets) {
    if (secret.length < WINDOW) continue;
    for (const v of variants(secret)) for (let i = 0; i + WINDOW <= v.length; i++) out.add(v.slice(i, i + WINDOW));
  }
  return out;
}

export const newSalt = (): string => randomBytes(16).toString('base64');
export const hashFragment = (salt: string, fragment: string): string => createHmac('sha256', Buffer.from(salt, 'base64')).update(fragment).digest('base64').slice(0, 22);

/** 比對器：給一個片段，回對不對得上。 */
export type Matcher = (fragment: string) => boolean;
export const plainMatcher = (set: ReadonlySet<string>): Matcher => (f) => set.has(f);
export const hashedMatcher = (salt: string, hashes: ReadonlySet<string>): Matcher => (f) => hashes.has(hashFragment(salt, f));

/** 一段文字裡有幾處。 */
export function countIn(text: string, match: Matcher): number {
  let found = 0;
  for (const m of text.matchAll(TOKEN)) {
    const token = m[0];
    for (let i = 0; i + WINDOW <= token.length; i++) {
      if (match(token.slice(i, i + WINDOW))) { found++; break; }
    }
  }
  return found;
}

/** 一個檔裡有幾處（分段讀，段與段之間重疊，跨段的也找得到；重疊造成的重複不扣，寧可多算）。讀不到丟出錯誤。 */
export function countInFile(path: string, match: Matcher): number {
  const fd = openSync(path, 'r');
  try {
    const size = statSync(path).size;
    let found = 0;
    const overlap = 256;
    const buffer = Buffer.alloc(Math.min(CHUNK, Math.max(size, 1)) + overlap);
    let carry = '';
    for (let pos = 0; pos < size;) {
      const n = readSync(fd, buffer, 0, Math.min(CHUNK, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const text = carry + buffer.subarray(0, n).toString('latin1');
      found += countIn(text, match);
      carry = text.slice(-overlap);
    }
    return found;
  } finally {
    closeSync(fd);
  }
}

export interface ScanResult {
  /** 找到幾處。 */
  found: number;
  /** 掃了幾個檔。 */
  files: number;
  /** 讀不到的檔或資料夾的個數。 */
  unread: number;
}

/** 掃好幾個位置（檔或資料夾，資料夾往下全部）；skip 回 true 的路徑跳過（不算沒讀到）。不跟著符號連結走。 */
export function scanPaths(paths: readonly string[], match: Matcher, skip: (path: string) => boolean = () => false): ScanResult {
  const result: ScanResult = { found: 0, files: 0, unread: 0 };
  // 一個位置在另一個位置裡面時（例如伺服器的資料夾在暫存資料夾裡）只掃一次。
  const seen = new Set<string>();
  const visit = (path: string) => {
    const key = resolve(path);
    if (seen.has(key) || skip(path)) return;
    seen.add(key);
    let stat;
    try { stat = lstatSync(path, { throwIfNoEntry: false }); } catch { result.unread++; return; }
    if (!stat) return;
    if (stat.isDirectory()) {
      let names: string[];
      try { names = readdirSync(path); } catch { result.unread++; return; }
      for (const name of names) {
        const child = join(path, name);
        if (!isLink(child)) visit(child);
      }
      return;
    }
    if (!stat.isFile()) return;
    try { result.found += countInFile(path, match); result.files++; } catch { result.unread++; }
  };
  for (const path of paths) visit(path);
  return result;
}

function isLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}
