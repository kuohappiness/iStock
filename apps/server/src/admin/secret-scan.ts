// check-secrets 的掃描（docs/tasks/skeleton.md 8-2）：在檔案與文字裡找保管處的金鑰。
// - 比對的範圍（createMatcher，2026-12-09 安全檢查後縮小）：永豐的兩把金鑰任何位置連續 MIN_RUN 個字（原樣、網址編碼；
//   base64 是 MIN_RUN_B64 個字）；API 金鑰的開頭 PREFIX 個字（`shioaji` 的標準錯誤會印出這一段，〈平台事實〉）；
//   保管處其他的值只比原樣、像金鑰的一段整段對上才算。
//   UTF-16 的檔（Windows PowerShell 5.1 的 > 與 Out-File 預設）去掉 NUL 再比一次。
// - 「一處」是一段連續的、像金鑰的字（英數字與 + / = % _ -）裡有對得上的。
// - 比對一律在服務（伺服器的帳號）裡做：使用者的帳號那邊（istock-admin）只把文字裡像金鑰的字段（tokens）經管理通道
//   送給服務，服務回哪幾段對得上。金鑰、片段與它們的雜湊都不離開服務（審查：給雜湊的話可以離線猜回整把）。
//   服務那邊有次數限制（createCheckBudget），每次比對記一筆 log。
// - 掃檔是非同步的，一段一段讀（CHUNK），段與段之間讓出主執行緒（伺服器裡跑時推播不停）；讀出來的位元組直接比，不轉成字串。
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { realish } from '../storage/data-dir.ts';

/** API 金鑰開頭這麼多個字對得上就算：`shioaji` 的標準錯誤印出的就是這一段。 */
const PREFIX = 10;
/** 永豐的金鑰在開頭以外，原樣（與網址編碼）至少要連續這麼多個字對得上才算。 */
const MIN_RUN = 24;
/** base64 的寫法要連續這麼多個字（等於原樣的 MIN_RUN 個字）。 */
const MIN_RUN_B64 = 32;
/** 保管處其他的值：像金鑰的一段比這個長的，從頭每這麼多個字切一段（最後一段對齊結尾），否則整段比。 */
const WHOLE_MAX = 256;
/** 服務與 istock-admin 的比對規則的版本：兩邊不一樣就請使用者重開伺服器。3：服務多回剩幾次比對（budget）。 */
export const SCAN_VERSION = 3;
const TOKEN = new RegExp(`[A-Za-z0-9+/=%_-]{${PREFIX},}`, 'g');
/**
 * 讀檔一段幾個位元組（2026-12-12 從 8 MB 改小：同一塊緩衝區重複用、不轉成字串，記憶體不跟著檔案大小長；
 * 一段在一般的電腦上比對約幾毫秒，段與段之間讓出主執行緒）。
 */
export const CHUNK = 256 * 1024;
/** 段與段之間重疊幾個位元組：最長的比對片段（WHOLE_MAX 個字）寫成 UTF-16 是兩倍，跨段的也要完整落在重疊裡。 */
const CHUNK_OVERLAP = 2 * WHOLE_MAX;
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
  /**
   * 一段位元組（讀檔的一段）裡有幾處：每段連續的、像金鑰的字（至少 PREFIX 個）裡有對得上的算一處。
   * 有 NUL 時（UTF-16）原樣與去掉 NUL 的取多的那一個。不轉成字串，只看像金鑰的那幾段（二進位檔也一樣）。
   */
  count(bytes: Uint8Array): number;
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

/** 比對的索引：每個片段開頭 PREFIX 個位元組的雜湊（Rabin–Karp，模 2^31 - 1），滑動時每個位置只算一次。 */
const MOD = 2_147_483_647;
const BASE = 257;
/** BASE 的 PREFIX - 1 次方：滑動時拿掉最前面那個位元組用。 */
const DROP = Array.from({ length: PREFIX - 1 }).reduce<number>((p) => (p * BASE) % MOD, 1);
/** 雜湊的快篩：先查這張表，有的才去 Map 找片段（大部分位置在這裡就結束）。 */
const FILTER_BITS = 20;
/** 像金鑰的字（和 TOKEN 同一組：英數字與 + / = % _ -）：一個位元組一格。 */
const IS_TOKEN = Uint8Array.from({ length: 256 }, (_, b) => (/[A-Za-z0-9+/=%_-]/.test(String.fromCharCode(b)) ? 1 : 0));

const hashOf = (bytes: Uint8Array, at: number) => { let h = 0; for (let k = 0; k < PREFIX; k++) h = (h * BASE + bytes[at + k]!) % MOD; return h; };

export function createMatcher(targets: MatchTargets): Matcher {
  /** 要找的片段（字）：永豐兩把的片段（PREFIX、MIN_RUN、MIN_RUN_B64 三種長度）與保管處其他的值整段比的那幾段。 */
  const needles = new Set<string>();
  const windows = (v: string, n: number) => { for (let i = 0; i + n <= v.length; i++) needles.add(v.slice(i, i + n)); };
  for (const key of targets.prefixed) if (key.length >= PREFIX) needles.add(key.slice(0, PREFIX));
  for (const key of [...targets.prefixed, ...targets.anywhere]) {
    const { plain, base64 } = variants(key);
    for (const v of plain) windows(v, MIN_RUN);
    for (const v of base64) windows(v, MIN_RUN_B64);
  }
  let unchecked = 0;
  for (const value of targets.whole) {
    let any = false;
    for (const [part] of value.matchAll(TOKEN)) {
      any = true;
      if (part.length <= WHOLE_MAX) { needles.add(part); continue; }
      for (let i = 0; i + WHOLE_MAX <= part.length; i += WHOLE_MAX) needles.add(part.slice(i, i + WHOLE_MAX));
      needles.add(part.slice(-WHOLE_MAX));
    }
    if (value && !any) unchecked++;
  }
  // 片段一律用 UTF-8 的位元組比（金鑰與 TOKEN 切出來的段都是 ASCII，和原本用 latin1 讀檔、用字比的結果一樣）。
  // 照開頭 PREFIX 個位元組的雜湊分組：每個位置只算一次雜湊、查一次，對得上的才逐字核對（雜湊撞到的在核對時排掉）。
  const index = new Map<number, Uint8Array[]>();
  const filter = new Uint8Array(1 << FILTER_BITS);
  const mask = (1 << FILTER_BITS) - 1;
  for (const needle of needles) {
    const bytes = Buffer.from(needle, 'utf8');
    if (bytes.length < PREFIX) continue;
    const h = hashOf(bytes, 0);
    filter[h & mask] = 1;
    const list = index.get(h);
    if (list) list.push(bytes); else index.set(h, [bytes]);
  }
  /** bytes[start, end) 裡有沒有任何片段。 */
  const findIn = (bytes: Uint8Array, start: number, end: number): boolean => {
    if (end - start < PREFIX || !index.size) return false;
    let h = hashOf(bytes, start);
    for (let i = start; ; i++) {
      if (filter[h & mask]) {
        for (const needle of index.get(h) ?? []) {
          if (i + needle.length > end) continue;
          let k = 0;
          while (k < needle.length && bytes[i + k] === needle[k]) k++;
          if (k === needle.length) return true;
        }
      }
      if (i + PREFIX >= end) return false;
      h = (h - ((bytes[i]! * DROP) % MOD) + MOD) % MOD;
      h = (h * BASE + bytes[i + PREFIX]!) % MOD;
    }
  };
  /** 一段位元組裡有幾段像金鑰的字（至少 PREFIX 個）裡有片段。 */
  const countRuns = (bytes: Uint8Array, length: number): number => {
    let n = 0;
    for (let i = 0; i < length;) {
      while (i < length && !IS_TOKEN[bytes[i]!]) i++;
      const start = i;
      while (i < length && IS_TOKEN[bytes[i]!]) i++;
      if (i - start >= PREFIX && findIn(bytes, start, i)) n++;
    }
    return n;
  };
  /** 去掉 NUL 的那一份（重複用，不夠大才換）。 */
  let stripped = new Uint8Array(0);
  const count = (bytes: Uint8Array): number => {
    const plain = countRuns(bytes, bytes.length);
    if (bytes.indexOf(0) < 0) return plain;
    if (stripped.length < bytes.length) stripped = new Uint8Array(bytes.length);
    let m = 0;
    for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) stripped[m++] = bytes[i]!;
    return Math.max(plain, countRuns(stripped, m));
  };
  const match = (token: string) => { const bytes = Buffer.from(token, 'utf8'); return findIn(bytes, 0, bytes.length); };
  return Object.assign(match, { unchecked, count });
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

/**
 * 讀一個檔，每次讀 CHUNK 個位元組，接在上一段最後 CHUNK_OVERLAP 個位元組後面交給 onChunk（buffer 重複用：onChunk 拿到的那一段只在呼叫的當下有效），
 * 最長的片段寫成 UTF-16 跨段也看得到；重疊造成的重複不扣，寧可多算。不照「行」切：沒有換行的大檔也一樣一段一段讀。
 * 每段之後讓出主執行緒（伺服器裡跑時推播不停）。回 onChunk 的總和；讀不到丟出錯誤。
 */
async function readInChunks(path: string, buffer: Buffer, onChunk: (chunk: Buffer) => number): Promise<number> {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    let found = 0;
    let kept = 0;
    for (let pos = 0; pos < size;) {
      const n = readSync(fd, buffer, kept, Math.min(CHUNK, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const length = kept + n;
      found += onChunk(buffer.subarray(0, length));
      kept = Math.min(CHUNK_OVERLAP, length);
      buffer.copy(buffer, 0, length - kept, length);
      await new Promise((r) => setImmediate(r));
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
  /**
   * 跳過的資料夾（不算沒讀到）：照真正的位置比（解開符號連結與目錄連結點），寫法不同（別名、大小寫、短檔名）也認得出來。
   * pathKey 是平台的 pathKey（Windows 不分大小寫）；給了 skipDirs 才用得到。
   */
  skipDirs?: readonly string[];
  pathKey?: (path: string) => string;
  /** 最上層的位置不存在時不算沒讀到（例如沒有用過 PowerShell 就沒有指令歷史）。沒給的位置不存在就算沒讀到。 */
  optional?: (path: string) => boolean;
}

/**
 * 掃好幾個位置（檔或資料夾，資料夾往下全部），每個檔一段一段交給 onChunk（見 readInChunks）。不跟著連結走。
 * 一個位置在另一個位置裡面時只掃一次：資料夾照真正的位置比，檔照完整的路徑比（只記最上層的位置，不記每個檔）。
 */
export async function scanPaths(paths: readonly string[], onChunk: (chunk: Buffer) => number, options: ScanOptions = {}): Promise<ScanResult> {
  const result: ScanResult = { found: 0, files: 0, unread: 0, hits: [], unreadPaths: [] };
  let root = 0;
  const where = (path: string) => ({ root, path: relative(resolve(paths[root]!), resolve(path)) || '.' });
  const missed = (path: string) => { result.unread++; result.unreadPaths.push(where(path)); };
  const skip = options.skip ?? (() => false);
  const key = options.pathKey ?? ((p: string) => p);
  /** 資料夾的真正位置；讀不到丟出錯誤。 */
  const realKey = (path: string) => key(realpathSync.native(path));
  const skipDirs = new Set<string>();
  for (const dir of options.skipDirs ?? []) { try { skipDirs.add(key(realish(dir))); } catch { /* 不存在的就沒有東西要跳過 */ } }
  /** 最上層的位置：資料夾的真正位置與檔的完整路徑。掃到其中一個就記進 seen，之後再遇到不掃。 */
  const rootDirs = new Set<string>();
  const rootFiles = new Set<string>();
  for (const path of paths) {
    try {
      if (lstatSync(path).isDirectory()) rootDirs.add(realKey(path)); else rootFiles.add(resolve(path));
    } catch { /* 不存在或讀不到的，輪到它的時候算沒讀到 */ }
  }
  const seen = new Set<string>();
  const buffer = Buffer.allocUnsafe(CHUNK + CHUNK_OVERLAP);
  const visit = async (path: string, top: boolean) => {
    if (skip(path)) return;
    let stat;
    try { stat = lstatSync(path, { throwIfNoEntry: false }); } catch { missed(path); return; }
    if (!stat) { if (top && !options.optional?.(path)) missed(path); return; }
    if (stat.isSymbolicLink()) { if (top) missed(path); return; }
    if (stat.isDirectory()) {
      if (skipDirs.size || rootDirs.size) {
        let real: string;
        try { real = realKey(path); } catch { missed(path); return; }
        if (skipDirs.has(real)) return;
        if (rootDirs.has(real)) { if (seen.has(real)) return; seen.add(real); }
      }
      let names: string[];
      try { names = readdirSync(path); } catch { missed(path); return; }
      for (const name of names) await visit(join(path, name), false);
      return;
    }
    if (!stat.isFile()) return;
    const file = resolve(path);
    if (rootFiles.has(file)) { if (seen.has(file)) return; seen.add(file); }
    try {
      const count = await readInChunks(path, buffer, onChunk);
      result.found += count;
      result.files++;
      if (count) result.hits.push({ ...where(path), count });
    } catch { missed(path); }
  };
  for (; root < paths.length; root++) await visit(paths[root]!, true);
  return result;
}
