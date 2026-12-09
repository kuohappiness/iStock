// check-secrets 的掃描（docs/tasks/skeleton.md 8-2）：在檔案與文字裡找保管處的金鑰。
// - 比對的範圍（createMatcher，2026-12-09 安全檢查後縮小）：永豐的兩把金鑰任何位置連續 MIN_RUN 個字（原樣、網址編碼；
//   base64 是 MIN_RUN_B64 個字）；API 金鑰的開頭 PREFIX 個字（`shioaji` 的標準錯誤會印出這一段，〈平台事實〉）；
//   保管處其他的值只比原樣、像金鑰的一段整段對上才算。
//   UTF-16 的檔（Windows PowerShell 5.1 的 > 與 Out-File 預設）去掉 NUL 再比一次。
// - 「一處」是一段連續的、像金鑰的字（英數字與 + / = % _ -）裡有對得上的。
// - 比對一律在服務（伺服器的帳號）裡做：使用者的帳號那邊（istock-admin）只把文字裡像金鑰的字段（tokens）經管理通道
//   送給服務，服務回哪幾段對得上。金鑰、片段與它們的雜湊都不離開服務（審查：給雜湊的話可以離線猜回整把）。
//   服務那邊有次數限制（createCheckBudget），每次比對記一筆 log。
// - 掃檔是非同步的，檔與檔之間讓出主執行緒（伺服器裡跑時推播不停）。
import { closeSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/** API 金鑰開頭這麼多個字對得上就算：`shioaji` 的標準錯誤印出的就是這一段。 */
const PREFIX = 10;
/** 永豐的金鑰在開頭以外，原樣（與網址編碼）至少要連續這麼多個字對得上才算。 */
const MIN_RUN = 24;
/** base64 的寫法要連續這麼多個字（等於原樣的 MIN_RUN 個字）。 */
const MIN_RUN_B64 = 32;
/** 保管處其他的值：像金鑰的一段比這個長的，從頭每這麼多個字切一段（最後一段對齊結尾），否則整段比。 */
const WHOLE_MAX = 256;
/** 服務與 istock-admin 的比對規則的版本：兩邊不一樣就請使用者重開伺服器。 */
export const SCAN_VERSION = 2;
const TOKEN = new RegExp(`[A-Za-z0-9+/=%_-]{${PREFIX},}`, 'g');
const CHUNK = 8 * 1024 * 1024;
/** 送給服務的字段最長幾個字：更長的切成重疊 OVERLAP 個字的幾段（管理通道一行最多 64 KB）。 */
export const TOKEN_MAX = 1000;
/** 切開的字段之間重疊幾個字：最長的比對片段（WHOLE_MAX）減 1，跨過切點的也在其中一段裡。 */
export const OVERLAP = WHOLE_MAX - 1;

/** 一把金鑰的幾種寫法：原樣與網址編碼（plain）、base64（三種對齊方式，去掉頭尾會受前後的字影響的部分）。 */
export function variants(secret: string): { plain: string[]; base64: string[] } {
  const plain = [...new Set([secret, encodeURIComponent(secret)])];
  const raw = Buffer.from(secret, 'utf8');
  const base64 = new Set<string>();
  // 金鑰在 base64 裡的位置可能從一組（3 個位元組、4 個字）的第 0、1、2 個位元組開始：前面補 shift 個位元組來編碼，
  // 和前面的字混在一起的第一組（shift > 0 時）、和後面的字混在一起的最後一組（沒剛好湊滿 3 個位元組時）不要。
  for (let shift = 0; shift < 3; shift++) {
    const b64 = Buffer.concat([Buffer.alloc(shift), raw]).toString('base64').replace(/=+$/, '');
    const head = shift > 0 ? 4 : 0;
    const tail = (shift + raw.length) % 3 === 0 ? 0 : 4;
    base64.add(b64.slice(head, Math.max(head, b64.length - tail)));
  }
  return { plain, base64: [...base64] };
}

/** 比對器：給一段字（像金鑰的字段），回裡面有沒有對得上的。unchecked：保管處其他的值裡，沒有任何一段比得到的值的個數（空的不算）。 */
export interface Matcher {
  (token: string): boolean;
  readonly unchecked: number;
}

export interface MatchTargets {
  /** 開頭 PREFIX 個字對得上就算的（永豐的 API 金鑰）。也算進 anywhere。 */
  prefixed: readonly string[];
  /** 任何位置連續 MIN_RUN 個字（base64 是 MIN_RUN_B64 個字）對得上就算的（永豐的兩把）。 */
  anywhere: readonly string[];
  /**
   * 保管處其他的值：只比原樣，像金鑰的每一段（PREFIX 個字以上，中間的 . : 等字元會斷開）整段對上才算；
   * 比 WHOLE_MAX 長的一段，從頭每 WHOLE_MAX 個字切一段、最後一段對齊結尾。
   */
  whole: readonly string[];
}

export function createMatcher(targets: MatchTargets): Matcher {
  /** 永豐兩把的片段：長度 → 片段（只有 PREFIX、MIN_RUN、MIN_RUN_B64 三種長度）。 */
  const byLength = new Map<number, Set<string>>();
  const add = (needle: string) => {
    let set = byLength.get(needle.length);
    if (!set) byLength.set(needle.length, (set = new Set()));
    set.add(needle);
  };
  const windows = (v: string, n: number) => { for (let i = 0; i + n <= v.length; i++) add(v.slice(i, i + n)); };
  for (const key of targets.prefixed) if (key.length >= PREFIX) add(key.slice(0, PREFIX));
  for (const key of [...targets.prefixed, ...targets.anywhere]) {
    const { plain, base64 } = variants(key);
    for (const v of plain) windows(v, MIN_RUN);
    for (const v of base64) windows(v, MIN_RUN_B64);
  }
  /** 其他的值整段比的那幾段（個數少，直接找子字串）。 */
  const whole = new Set<string>();
  let unchecked = 0;
  for (const value of targets.whole) {
    let any = false;
    for (const [part] of value.matchAll(TOKEN)) {
      any = true;
      if (part.length <= WHOLE_MAX) { whole.add(part); continue; }
      for (let i = 0; i + WHOLE_MAX <= part.length; i += WHOLE_MAX) whole.add(part.slice(i, i + WHOLE_MAX));
      whole.add(part.slice(-WHOLE_MAX));
    }
    if (value && !any) unchecked++;
  }
  const lengths = [...byLength.entries()].sort((x, y) => x[0] - y[0]);
  const wholeList = [...whole];
  const match = (token: string) => {
    for (const [n, set] of lengths) for (let i = 0; i + n <= token.length; i++) if (set.has(token.slice(i, i + n))) return true;
    return wholeList.some((w) => token.includes(w));
  };
  return Object.assign(match, { unchecked });
}

/** 文字裡像金鑰的字段（有 NUL 的另外去掉 NUL 再切一次）；太長的切成重疊的幾段。 */
export function tokensIn(text: string): string[] {
  const out: string[] = [];
  const add = (t: string) => {
    if (t.length <= TOKEN_MAX) { out.push(t); return; }
    for (let i = 0; i < t.length; i += TOKEN_MAX - OVERLAP) {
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
  const count = (t: string) => { let n = 0; for (const m of t.matchAll(TOKEN)) if (match(m[0])) n++; return n; };
  const plain = count(text);
  return text.includes('\0') ? Math.max(plain, count(text.replaceAll('\0', ''))) : plain;
}

/**
 * 比對的次數：一開始有 capacity 次，用掉的每 refillMs 回一次（最多回到 capacity）。伺服器重開就重新算。
 * take(need) 要還有 need 次以上才用掉一次（開始一次完整的檢查時要求留夠，免得掃到一半用完）；不夠回要等幾毫秒。
 */
export function createCheckBudget(options: { capacity: number; refillMs: number; nowMs: () => number }) {
  let left = options.capacity;
  let last = options.nowMs();
  return {
    take(need = 1): { ok: true; left: number } | { ok: false; waitMs: number } {
      const now = options.nowMs();
      const back = Math.floor((now - last) / options.refillMs);
      if (back > 0) { left = Math.min(options.capacity, left + back); last += back * options.refillMs; }
      if (left >= options.capacity) last = now; // 滿的時候不累積
      if (left < need) return { ok: false, waitMs: Math.max(1, last + (need - left) * options.refillMs - now) };
      left--;
      return { ok: true, left };
    },
  };
}

/** 讀一個檔，分段交給 onText（段與段之間重疊 2 × WHOLE_MAX 個位元組，最長的片段寫成 UTF-16 跨段也看得到；重疊造成的重複不扣，寧可多算）。回 onText 的總和。讀不到丟出錯誤。 */
export async function readInChunks(path: string, onText: (text: string) => number | Promise<number>): Promise<number> {
  const fd = openSync(path, 'r');
  try {
    const size = statSync(path).size;
    let found = 0;
    // 最長的比對片段（WHOLE_MAX 個字）在 UTF-16 裡是兩倍的位元組，跨段的也要完整落在重疊裡。
    const overlap = 2 * WHOLE_MAX;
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
