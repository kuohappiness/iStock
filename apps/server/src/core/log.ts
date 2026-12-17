// log 模組（docs/tasks/skeleton.md 3a 第 7 點；backlog 技術債「log 與錯誤訊息自動遮蔽金鑰與帳號」的前半）。
// - 每一行是一筆 JSON 紀錄，寫在資料夾的 logs/，一天一個檔（台北的日期），留 14 天。
// - 寫出去之前遮蔽：保管處裡的每一個值、幾個值用「:」接起來的寫法（shioaji 的認證是「金鑰:密鑰」）、它們的 base64 與網址編碼；
//   金鑰的樣式沿用 tools/leak-scan.mjs 的規則（同一套規則只寫一份）。
// - 不寫：請求與對來源的請求的標頭、網址（整個換掉：`?` 之後的部分可能有金鑰，主機可能是私人網路的網址）、配對碼、裝置的鑰匙、
//   推播的端點、信箱、價格與數量、使用者取的名字（裝置的名稱、群組名稱）、自選股的備註。欄位名稱在下面的 DROP 裡的，值一律換成 <不記>。
// - 本機的名字（資料夾、家目錄、作業系統的使用者名稱、電腦名稱）由進入點交給 log，照字面換掉（不分大小寫，`\` 與 `/` 兩種寫法）：
//   不靠猜路徑長什麼樣子，名字有撇號、資料夾在外接磁碟、沒有磁碟代號或相對的路徑都遮得到。下面路徑的規則是第二層。
// - 文字裡的 Windows 路徑（C:\…，中間有空白也一樣）整段換掉；價格、數量的寫法（price=、total_volume:、avg_price 48.2、
//   4835@12000、成交價 4835、12 張）的數字換掉。
// - log 檔寫不進去（磁碟滿、權限）：那一天不再寫檔、只印到標準輸出，伺服器照樣跑。
// - 錯誤只記名稱、代碼與遮蔽過的訊息，不記堆疊（堆疊裡的路徑可能有使用者名稱）。
// 事件名稱是程式裡寫死的字（例如 storage.gap），不接受外面來的文字。
import { createWriteStream, mkdirSync, readdirSync, rmSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { join } from 'node:path';
import { addDays, localParts, microsToLocalText } from '@istock/model';
import type { Micros } from '@istock/model';
import { scanText } from '../../../../tools/leak-scan.mjs';

export type LogLevel = 'info' | 'warn' | 'error';
export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, error: unknown, fields?: LogFields): void;
  /** 寫到這裡為止的都寫進檔案了。 */
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface LoggerOptions {
  /** 資料夾裡的 logs/。 */
  dir: string;
  /** 系統時鐘（epoch 微秒）。 */
  now: () => Micros;
  /** 保管處裡現在的每一個值（第 4 段的保管處；測試用假的）。每寫一行都重新拿一次。 */
  secrets?: () => readonly string[];
  /** 本機的名字：資料夾、家目錄、作業系統的使用者名稱、電腦名稱（見檔頭）。 */
  identities?: readonly string[];
  /** 💡 留幾天。 */
  retentionDays?: number;
  /** 另外印到哪裡（伺服器的標準輸出）；印的是遮蔽過的同一行。 */
  echo?: (line: string) => void;
}

const MASK = '<遮蔽>';
const OMIT = '<不記>';
const FILE = /^istock-(\d{4}-\d{2}-\d{2})\.log$/;
const EVENT = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/i;

/** 欄位名稱（照小駝峰、底線、連字號拆開）裡有這些字的，值一律不記。 */
const DROP = new Set([
  // 價格與數量
  'price', 'prices', 'size', 'sizes', 'volume', 'volumes', 'qty', 'quantity', 'quantities', 'amount', 'amounts', 'turnover',
  'open', 'high', 'low', 'close', 'last', 'bid', 'bids', 'ask', 'asks', 'ohlc', 'level', 'levels',
  // 標頭、網址的查詢字串、內容
  'header', 'headers', 'query', 'search', 'body', 'cookie', 'cookies', 'authorization', 'auth',
  // 金鑰、密碼、配對碼、裝置的鑰匙、推播
  'key', 'keys', 'secret', 'secrets', 'token', 'tokens', 'password', 'passwords', 'passwd', 'pwd', 'passphrase', 'credential',
  'credentials', 'pairing', 'endpoint', 'endpoints', 'subscription', 'p256dh',
  // 信箱、帳號
  'email', 'mail', 'login', 'account', 'accounts',
  // 使用者取的名字（裝置的名稱、群組名稱）
  'label', 'labels', 'name', 'names', 'nickname', 'title',
  // 自選股的備註（docs/tasks/watchlist-editing.md 3.2；第二層：寫 log 的地方本來就不帶備註的字）
  'note', 'notes', 'memo', 'memos',
  // 畫的線（docs/tasks/drawing.md 3.2；第二層：寫 log 的地方本來就不帶線的內容與代號）
  'text', 'texts', 'drawing', 'drawings', 'annotation', 'annotations',
  // 價格與數量的其他寫法
  'px', 'vol', 'shares', 'lots', 'cost', 'balance', 'pnl', 'value', 'values',
]);
const DROP_WHOLE = new Set(['limitup', 'limitdown']);

function dropKey(key: string): boolean {
  if (DROP_WHOLE.has(key.toLowerCase())) return true;
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).some((part) => DROP.has(part));
}

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const b64url = (text: string) => Buffer.from(text, 'utf8').toString('base64url');

/** 一個值會出現在 log 裡的各種寫法：原樣、全大寫與全小寫、網址編碼、base64（標準與網址用的，含不含補位的 =）、十六進位。 */
function forms(value: string): string[] {
  const hex = Buffer.from(value, 'utf8').toString('hex');
  const out = new Set([value, value.toUpperCase(), value.toLowerCase(), encodeURIComponent(value), b64(value), b64(value).replace(/=+$/, ''), b64url(value), hex, hex.toUpperCase()]);
  return [...out];
}

/** 保管處的值與它們接起來的寫法，長的先換（短的可能是長的一部分）。太短的值（4 個字以下）不換：會把一般的字也換掉。 */
function secretForms(secrets: readonly string[]): string[] {
  const values = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length > 4))];
  const out = new Set<string>();
  for (const a of values) {
    for (const f of forms(a)) out.add(f);
    for (const b of values) if (a !== b) for (const f of forms(`${a}:${b}`)) out.add(f);
  }
  return [...out].filter((f) => f.length > 4).sort((x, y) => y.length - x.length);
}

/**
 * 本機的名字照字面換掉：不分大小寫，`\` 與 `/` 兩種寫法。3 個字以上的，前後不是英文字母或數字就換（不換掉別的字的一部分）；
 * 2 個字以下的（例如兩個字的中文名字）只換夾在路徑分隔符之間的（不把一般的字也換掉）。名字換掉之後，路徑與網址的規則就認不出
 * 那是路徑或網址，所以後面那一截一起換：接著路徑分隔符的到引號、角括號或換行為止（私人的資料夾、檔名，可能有空白）；
 * 接著 `:` 或 `?` 的到空白為止（網址的主機是本機時的連接埠、路徑與查詢字串）。在網址與路徑的規則之前換：名字裡有撇號時，
 * 那兩個規則會停在撇號，把名字切成兩半。
 */
function identityPattern(identities: readonly string[]): RegExp | undefined {
  const long = new Set<string>();
  const short = new Set<string>();
  for (const value of identities) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const target = value.trim().length < 3 ? short : long;
    for (const form of [value, value.replaceAll('\\', '/'), value.replaceAll('/', '\\')]) target.add(form);
  }
  const alternatives = (set: Set<string>) => [...set].sort((a, b) => b.length - a.length).map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const tail = String.raw`(?:[\\/][^"'<>|\r\n]*|[:?][^\s"'<>]*)?`;
  const parts: string[] = [];
  if (long.size) parts.push(`(?<![A-Za-z0-9])(?:${alternatives(long)})(?![A-Za-z0-9])${tail}`);
  if (short.size) parts.push(String.raw`(?<=[\\/])(?:${alternatives(short)})(?=[\\/"'\s]|$)` + tail);
  return parts.length ? new RegExp(parts.join('|'), 'gi') : undefined;
}

const URL_LIKE = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>`]*/gi;
const PATH_QUERY = /(\/[^\s?"'<>`]*)\?[^\s"'<>`]*/g;
const EMAIL = /[\w.%+-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}/gi;
/** Windows 的路徑（C:\ 或 C:/ 開頭）：到引號、角括號或換行為止整段換掉（使用者名稱裡可能有空白）。 */
const WINDOWS_PATH = /\b[A-Za-z]:[\\/][^"'<>|\r\n]*/g;
/** 網路磁碟（\\主機\分享\…）與長路徑的前綴（\\?\C:\…）：一樣整段換掉。 */
const UNC_PATH = /\\\\[^\\/\s"'<>|]+[\\/][^"'<>|\r\n]*/g;
/** 引號裡 / 開頭的路徑：引號裡整段換掉（使用者名稱裡可能有空白）。 */
const QUOTED_PATH = /(['"])\/[^'"\r\n]*\1/g;
/** 沒有引號、/ 開頭的家目錄（Linux、macOS、WSL、Git Bash）：使用者名稱那一段到下一個 / 為止（可能有空白），連同後面的路徑換掉。 */
const HOME_PATH = /(?:\/mnt)?(?:\/[A-Za-z])?\/(?:home|Users)\/[^/\r\n"'<>]*(?:\/[^\s"'<>]*)?/g;
/** 文字裡「price=4835」「total_volume:12345」「avg_price 48.2」「ohlc 4810/4840」這種寫法的數字（欄位名稱含這些字就算）。 */
const NUMBER_AFTER = /\b(\w*?(?:price|size|volume|vol|qty|quantity|amount|turnover|open|high|low|close|last|bid|ask|ohlc|px|shares)\w*)(["']?\s*[:=]\s*|\s+)-?\d+(?:[.,/]\d+)*/gi;
/** 「4835@12000」：價格 @ 數量。 */
const PRICE_AT = /-?\d+(?:[.,]\d+)*@-?\d+(?:[.,]\d+)*/g;
/** 中文的寫法：「成交價 4835」「成交量 12」「張數 12」與「12 張」「1000 股」「48.35 元」。 */
const ZH_NUMBER_AFTER = /(價|量|張數|股數|金額|成交值)(\s*[:：=]?\s*)-?\d+(?:[.,]\d+)*/g;
const ZH_NUMBER_BEFORE = /-?\d+(?:[.,]\d+)*(\s*)(張|股|元)/g;

/** 遮蔽一段文字：保管處的值、本機的名字、網址、信箱、價格與數量，再一個字一個字用 tools/leak-scan.mjs 的規則看。 */
export function redactText(text: string, secrets: readonly string[], identities: readonly string[] = []): string {
  let out = text;
  for (const form of secretForms(secrets)) out = out.split(form).join(MASK);
  const local = identityPattern(identities);
  if (local) out = out.replace(local, '<本機>');
  out = out.replace(URL_LIKE, '<網址>').replace(UNC_PATH, '<路徑>').replace(WINDOWS_PATH, '<路徑>').replace(QUOTED_PATH, '$1<路徑>$1')
    .replace(HOME_PATH, '<路徑>').replace(PATH_QUERY, `$1?${OMIT}`).replace(EMAIL, '<信箱>')
    .replace(NUMBER_AFTER, `$1$2${OMIT}`).replace(PRICE_AT, OMIT).replace(ZH_NUMBER_AFTER, `$1$2${OMIT}`).replace(ZH_NUMBER_BEFORE, `${OMIT}$1$2`);
  return out.split(/(\s+)/).map((token) => (token.trim() && scanText(token, { kind: 'message' }).length ? MASK : token)).join('');
}

/** 欄位的值換成可以寫的樣子：物件最多三層，清單最多 20 個。 */
function clean(value: unknown, redact: (text: string) => string, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return redact(value);
  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code;
    return { name: redact(value.name), ...(typeof code === 'string' || typeof code === 'number' ? { code: redact(String(code)) } : {}), message: redact(value.message) };
  }
  if (depth >= 3) return '<…>';
  if (Array.isArray(value)) return value.length > 20 ? { count: value.length } : value.map((item) => clean(item, redact, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = redact(key);
      out[safeKey] = dropKey(key) ? OMIT : clean(item, redact, depth + 1);
    }
    return out;
  }
  return undefined;
}

export function createLogger(options: LoggerOptions): Logger {
  const retention = options.retentionDays ?? 14;
  const secrets = () => options.secrets?.() ?? [];
  const identities = options.identities ?? [];
  mkdirSync(options.dir, { recursive: true });
  let day: string | undefined;
  let stream: WriteStream | undefined;
  let closed = false;
  /** 寫不進去的那一天：不再開檔（隔天再試）。 */
  let brokenDay: string | undefined;

  /** 留 retention 天：檔名的日期比今天早 retention 天以上的刪掉。 */
  const prune = (today: string) => {
    const oldest = addDays(today, -(retention - 1));
    for (const name of readdirSync(options.dir)) {
      const m = FILE.exec(name);
      if (m && m[1]! < oldest) rmSync(join(options.dir, name), { force: true });
    }
  };

  const streamFor = (ts: Micros): WriteStream | undefined => {
    const today = localParts(ts, 'TWSE').day;
    if (brokenDay === today) return undefined;
    if (today !== day || !stream) {
      stream?.end();
      day = today;
      const opened = createWriteStream(join(options.dir, `istock-${today}.log`), { flags: 'a' });
      // 寫不進去（磁碟滿、權限、檔名被資料夾佔住）：沒接的話整個程序會結束。這一天改成只印到標準輸出。
      opened.on('error', (error: NodeJS.ErrnoException) => {
        brokenDay = today;
        if (stream === opened) stream = undefined;
        options.echo?.(JSON.stringify({ level: 'error', event: 'log.write-failed', code: typeof error.code === 'string' ? error.code : 'unknown' }));
      });
      stream = opened;
      try { prune(today); } catch { /* 下一次換日再刪 */ }
    }
    return stream;
  };

  const write = (level: LogLevel, event: string, fields: LogFields | undefined, error?: unknown) => {
    if (closed) return;
    const ts = options.now();
    const list = secrets();
    const redact = (text: string) => redactText(text, list, identities);
    const record: Record<string, unknown> = { t: `${microsToLocalText(ts, 'TWSE')}+08:00`, level, event: EVENT.test(event) && event.length <= 64 ? event : 'invalid-event' };
    const cleaned = clean(fields ?? {}, redact, 0) as Record<string, unknown>;
    for (const [key, value] of Object.entries(cleaned)) if (!(key in record)) record[key] = value;
    if (error !== undefined) record.error = clean(error instanceof Error ? error : { message: String(error) }, redact, 1);
    const line = JSON.stringify(record);
    streamFor(ts)?.write(`${line}\n`);
    options.echo?.(line);
  };

  return {
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, error, fields) => write('error', event, fields, error),
    flush: () => new Promise<void>((resolve) => { if (!stream) resolve(); else stream.write('', () => resolve()); }),
    close: () => new Promise<void>((resolve) => {
      closed = true;
      if (!stream) { resolve(); return; }
      stream.end(() => resolve());
      stream = undefined;
    }),
  };
}

/** 測試與工具用：今天的 log 檔名。 */
export const logFileName = (ts: Micros): string => `istock-${localParts(ts, 'TWSE').day}.log`;
