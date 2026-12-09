// check-secrets 的掃描（docs/tasks/skeleton.md 8-2）：在檔案與文字裡找保管處的金鑰。
// - 比對的範圍（createMatcher）：永豐的兩把金鑰任何位置連續 MIN_RUN 個字（原樣、base64 與網址編碼三種寫法）；
//   API 金鑰的開頭 PREFIX 個字（`shioaji` 的標準錯誤會印出這一段，〈平台事實〉）；保管處其他的值只比原樣、
//   在固定的位置切成 MIN_RUN 個字的幾段（2026-12-09 安全檢查後縮小範圍；原本是保管處每個值任何位置的 10 個字）。
//   UTF-16 的檔（Windows PowerShell 5.1 的 > 與 Out-File 預設）去掉 NUL 再比一次。
// - 「一處」是一段連續的、像金鑰的字（英數字與 + / = % _ -）裡有對得上的。
// - 比對一律在服務（伺服器的帳號）裡做：使用者的帳號那邊（istock-admin）只把文字裡像金鑰的字段（tokens）經管理通道
//   送給服務，服務回哪幾段對得上。金鑰、片段與它們的雜湊都不離開服務（審查：給雜湊的話可以離線猜回整把）。
//   服務那邊有次數限制（createCheckBudget），每次比對記一筆 log。
// - 掃檔是非同步的，檔與檔之間讓出主執行緒（伺服器裡跑時推播不停）。
import { closeSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/** API 金鑰開頭這麼多個字對得上就算：`shioaji` 的標準錯誤印出的就是這一段。 */
export const PREFIX = 10;
/** 開頭以外的位置至少要連續這麼多個字對得上才算。 */
export const MIN_RUN = 24;
/** 服務與 istock-admin 的比對規則的版本：兩邊不一樣就請使用者重開伺服器。 */
export const SCAN_VERSION = 2;
const TOKEN = new RegExp(`[A-Za-z0-9+/=%_-]{${PREFIX},}`, 'g');
const CHUNK = 8 * 1024 * 1024;
/** 送給服務的字段最長幾個字：更長的切成重疊 MIN_RUN - 1 個字的幾段（管理通道一行最多 64 KB）。 */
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
  return [...out].filter((v) => v.length >= MIN_RUN);
}

/** 比對器：給一段字（像金鑰的字段），回裡面有沒有對得上的。 */
export type Matcher = (token: string) => boolean;

export interface MatchTargets {
  /** 開頭 PREFIX 個字對得上就算的（永豐的 API 金鑰）。也算進 anywhere。 */
  prefixed: readonly string[];
  /** 任何位置連續 MIN_RUN 個字（三種寫法）對得上就算的（永豐的兩把）。 */
  anywhere: readonly string[];
  /** 只比原樣、在固定的位置（從頭每 MIN_RUN 個字，最後一段對齊結尾）切開的幾段（保管處其他的值）。 */
  pieces: readonly string[];
}

/** 要找的片段：長度 PREFIX 的（只有開頭那段）與長度 MIN_RUN 的。比 MIN_RUN 短的值只比開頭（prefixed）。 */
export function needles(targets: MatchTargets): { short: Set<string>; long: Set<string> } {
  const short = new Set<string>();
  const long = new Set<string>();
  for (const key of targets.prefixed) if (key.length >= PREFIX) short.add(key.slice(0, PREFIX));
  for (const key of [...targets.prefixed, ...targets.anywhere]) {
    for (const v of variants(key)) for (let i = 0; i + MIN_RUN <= v.length; i++) long.add(v.slice(i, i + MIN_RUN));
  }
  for (const value of targets.pieces) {
    // 只切像金鑰的字那幾段（中間有 . 之類的字，字段本來就在那裡斷開）。
    for (const [part] of value.matchAll(TOKEN)) {
      if (part.length < MIN_RUN) continue;
      for (let i = 0; i + MIN_RUN <= part.length; i += MIN_RUN) long.add(part.slice(i, i + MIN_RUN));
      long.add(part.slice(-MIN_RUN));
    }
  }
  return { short, long };
}

export function createMatcher(targets: MatchTargets): Matcher {
  const { short, long } = needles(targets);
  return (token) => {
    for (let i = 0; i + PREFIX <= token.length; i++) {
      if (short.has(token.slice(i, i + PREFIX))) return true;
      if (i + MIN_RUN <= token.length && long.has(token.slice(i, i + MIN_RUN))) return true;
    }
    return false;
  };
}

/** 文字裡像金鑰的字段（有 NUL 的另外去掉 NUL 再切一次）；太長的切成重疊的幾段。 */
export function tokensIn(text: string): string[] {
  const out: string[] = [];
  const add = (t: string) => {
    if (t.length <= TOKEN_MAX) { out.push(t); return; }
    for (let i = 0; i < t.length; i += TOKEN_MAX - (MIN_RUN - 1)) {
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
 * take() 用掉一次；沒有了回要等幾毫秒。
 */
export function createCheckBudget(options: { capacity: number; refillMs: number; nowMs: () => number }) {
  let left = options.capacity;
  let last = options.nowMs();
  return {
    take(): { ok: true; left: number } | { ok: false; waitMs: number } {
      const now = options.nowMs();
      const back = Math.floor((now - last) / options.refillMs);
      if (back > 0) { left = Math.min(options.capacity, left + back); last += back * options.refillMs; }
      if (left >= options.capacity) last = now; // 滿的時候不累積
      if (left <= 0) return { ok: false, waitMs: Math.max(1, last + options.refillMs - now) };
      left--;
      return { ok: true, left };
    },
  };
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
