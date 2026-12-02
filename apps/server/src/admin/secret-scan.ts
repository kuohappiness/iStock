// check-secrets 的掃描（docs/tasks/skeleton.md 8-2）：在檔案與文字裡找保管處的金鑰。
// - 找的不只是整把金鑰：任何連續 WINDOW 個字的片段都算（`shioaji` 的標準錯誤會印出金鑰的前 10 個字，〈平台事實〉），
//   原樣、base64 與網址編碼三種寫法；UTF-16 的檔（Windows PowerShell 5.1 的 > 與 Out-File 預設）去掉 NUL 再比一次。
// - 「一處」是一段連續的、像金鑰的字（英數字與 + / = % _ -）裡有至少一個片段對得上。
// - 比對一律在服務（伺服器的帳號）裡做：使用者的帳號那邊（istock-admin）只把文字裡像金鑰的字段（tokens）經管理通道
//   送給服務，服務回哪幾段對得上。金鑰、片段與它們的雜湊都不離開服務（審查：給雜湊的話可以離線猜回整把）。
// - 掃檔是非同步的，檔與檔之間讓出主執行緒（伺服器裡跑時推播不停）。
import { closeSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/** 片段的長度：比 `shioaji` 印出來的前 10 個字短就抓不到，所以就是 10。 */
export const WINDOW = 10;
const TOKEN = /[A-Za-z0-9+/=%_-]{10,}/g;
const CHUNK = 8 * 1024 * 1024;
/** 送給服務的字段最長幾個字：更長的切成重疊 WINDOW - 1 個字的幾段（管理通道一行最多 64 KB）。 */
export const TOKEN_MAX = 1000;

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

/** 比對器：給一個片段，回對不對得上。 */
export type Matcher = (fragment: string) => boolean;
export const plainMatcher = (set: ReadonlySet<string>): Matcher => (f) => set.has(f);

/** 一段字有沒有任何片段對得上。 */
export function tokenMatches(token: string, match: Matcher): boolean {
  for (let i = 0; i + WINDOW <= token.length; i++) if (match(token.slice(i, i + WINDOW))) return true;
  return false;
}

/** 文字裡像金鑰的字段（有 NUL 的另外去掉 NUL 再切一次）；太長的切成重疊的幾段。 */
export function tokensIn(text: string): string[] {
  const out: string[] = [];
  const add = (t: string) => {
    if (t.length <= TOKEN_MAX) { out.push(t); return; }
    for (let i = 0; i < t.length; i += TOKEN_MAX - (WINDOW - 1)) {
      out.push(t.slice(i, i + TOKEN_MAX));
      if (i + TOKEN_MAX >= t.length) break;
    }
  };
  for (const m of text.matchAll(TOKEN)) add(m[0]);
  if (text.includes('\0')) for (const m of text.replaceAll('\0', '').matchAll(TOKEN)) add(m[0]);
  return out;
}

/** 一段文字裡有幾處。有 NUL 時（UTF-16）原樣與去掉 NUL 的取多的那一個。 */
export function countIn(text: string, match: Matcher): number {
  const count = (t: string) => { let n = 0; for (const m of t.matchAll(TOKEN)) if (tokenMatches(m[0], match)) n++; return n; };
  const plain = count(text);
  return text.includes('\0') ? Math.max(plain, count(text.replaceAll('\0', ''))) : plain;
}

/** 讀一個檔，分段交給 onText（段與段之間重疊 256 個字，跨段的也看得到；重疊造成的重複不扣，寧可多算）。回 onText 的總和。讀不到丟出錯誤。 */
export async function readInChunks(path: string, onText: (text: string) => number | Promise<number>): Promise<number> {
  const fd = openSync(path, 'r');
  try {
    const size = statSync(path).size;
    let found = 0;
    const overlap = 256;
    const buffer = Buffer.alloc(Math.min(CHUNK, Math.max(size, 1)));
    let carry = '';
    for (let pos = 0; pos < size;) {
      const n = readSync(fd, buffer, 0, Math.min(CHUNK, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const text = carry + buffer.subarray(0, n).toString('latin1');
      found += await onText(text);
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
  /** 讀不到的位置的個數（最上層的位置是連結、讀不到的檔或資料夾）。 */
  unread: number;
  /** 找到的在哪裡：第幾個位置（照傳進來的順序，從 0 起）、在它底下的相對路徑、幾處（不含內容）。 */
  hits: { root: number; path: string; count: number }[];
  /** 讀不到的在哪裡（同上）。 */
  unreadPaths: { root: number; path: string }[];
}

export interface ScanOptions {
  /** 回 true 的路徑跳過（不算沒讀到）。 */
  skip?: (path: string) => boolean;
  /** 最上層的位置不存在時不算沒讀到（例如沒有用過 PowerShell 就沒有指令歷史）。沒給的位置不存在就算沒讀到。 */
  optional?: (path: string) => boolean;
}

/** 掃好幾個位置（檔或資料夾，資料夾往下全部）。不跟著連結走；一個位置在另一個位置裡面時只掃一次。 */
export async function scanPaths(paths: readonly string[], onText: (text: string) => number | Promise<number>, options: ScanOptions = {}): Promise<ScanResult> {
  const result: ScanResult = { found: 0, files: 0, unread: 0, hits: [], unreadPaths: [] };
  let root = 0;
  const where = (path: string) => ({ root, path: relative(resolve(paths[root]!), resolve(path)) || '.' });
  const missed = (path: string) => { result.unread++; result.unreadPaths.push(where(path)); };
  const skip = options.skip ?? (() => false);
  const seen = new Set<string>();
  const visit = async (path: string, top: boolean) => {
    const key = resolve(path);
    if (seen.has(key) || skip(path)) return;
    seen.add(key);
    let stat;
    try { stat = lstatSync(path, { throwIfNoEntry: false }); } catch { missed(path); return; }
    if (!stat) { if (top && !options.optional?.(path)) missed(path); return; }
    if (stat.isSymbolicLink()) { if (top) missed(path); return; }
    if (stat.isDirectory()) {
      let names: string[];
      try { names = readdirSync(path); } catch { missed(path); return; }
      for (const name of names) await visit(join(path, name), false);
      return;
    }
    if (!stat.isFile()) return;
    try {
      const count = await readInChunks(path, onText);
      result.found += count;
      result.files++;
      if (count) result.hits.push({ ...where(path), count });
    } catch { missed(path); }
    await new Promise((r) => setImmediate(r));
  };
  for (; root < paths.length; root++) await visit(paths[root]!, true);
  return result;
}
