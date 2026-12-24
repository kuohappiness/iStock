// check-secrets 在使用者的帳號那邊掃的位置（docs/tasks/skeleton.md 8-2）：repo 的工作樹、PowerShell 的指令歷史檔、
// 所有程序的命令列。這個程序裡沒有金鑰：把文字裡像金鑰的字段（secret-scan.ts 的 tokensIn）收起來、去掉重複，
// 分批經管理通道交給服務比對（ask），服務只回哪幾段對得上。印出來的只有個數（istock-admin），路徑與內容都不印。
// 服務那邊比對有次數限制（sources/sinopac.ts 的 SECRET_CHECKS）：批數比剩的次數多時，先說要等多久，用完之後每回一次送一批。
import { join } from 'node:path';
import type { MeasurePlatform, Platform } from '../platform/index.ts';
import { scanPaths, tokensIn } from './secret-scan.ts';
import type { ScanResult } from './secret-scan.ts';

/** 工作樹裡不掃的：.git（物件是壓縮過的，掃了也找不到）、套件。錄行情的資料夾（只有服務的帳號讀得到，由服務那邊掃）照真正的位置跳過。 */
const SKIP = new Set(['.git', 'node_modules']);
/** 一批送幾個字的字段（管理通道一行最多 65,536 個字，JSON 還要跳脫）。 */
const BATCH_CHARS = 40_000;
/** 次數用完之後，每批之間多等這麼久，確定服務那邊已經回了一次（它的時鐘和這邊不完全同步）。 */
const REFILL_SLACK_MS = 2_000;

export interface UserScanResult extends ScanResult {
  /** 讀了幾個程序的命令列。 */
  processes: number;
}

/** 服務那邊比對：給一批字段，回對得上的那幾個的位置（從 0 算）。 */
export type AskService = (tokens: string[]) => Promise<number[]>;

export interface UserScanBudget {
  /** 服務那邊還剩幾次比對（check-secrets 回的 budget.left）。 */
  left: number;
  /** 用掉的多久回一次（budget.refillMs）。 */
  refillMs: number;
  /** 批數比剩的次數多：開始送之前呼叫一次，給批數、剩的次數與大約要等多久（毫秒）。 */
  onWait: (batches: number, left: number, waitMs: number) => void;
  sleep: (ms: number) => Promise<void>;
}

/** 上一次服務那邊掃了幾個檔、花幾秒（check-secrets-last）。 */
export interface ScanCost { files: number; seconds: number }

/** check-secrets 開始掃時先印的一行：服務那邊掃完才回結果，中間沒有東西可以印。 */
export function scanningLine(last: ScanCost | null): string {
  const cost = last ? `上次掃了 ${last.files.toLocaleString('en-US')} 個檔、花了約 ${Math.max(1, Math.round(last.seconds / 60))} 分鐘` : '檔案多時要幾十分鐘';
  return `掃描中：${cost}。掃完之前不會再印東西，不是當掉，不要關掉這個視窗`;
}

export async function scanUserSide(
  repoRoot: string, ask: AskService,
  platform: Pick<MeasurePlatform, 'historyDirs' | 'commandLines'> & Pick<Platform, 'pathKey'>, budget?: UserScanBudget,
): Promise<UserScanResult> {
  const counts = new Map<string, number>();
  const collect = (text: string) => { for (const t of tokensIn(text)) counts.set(t, (counts.get(t) ?? 0) + 1); };
  const history = platform.historyDirs();
  const files = await scanPaths([repoRoot, ...history], (chunk) => { collect(chunk.toString('latin1')); return 0; }, {
    skip: (path) => SKIP.has(path.split(/[\\/]/).at(-1) ?? ''),
    skipDirs: [join(repoRoot, '.local', 'recordings')], pathKey: platform.pathKey,
    optional: (path) => history.includes(path),
  });
  const lines = await platform.commandLines();
  const processes = lines?.filter((l) => l.trim()).length ?? 0;
  for (const line of lines ?? []) collect(line);
  const batches: string[][] = [];
  let size = Infinity;
  for (const token of counts.keys()) {
    if (size + token.length > BATCH_CHARS) { batches.push([]); size = 0; }
    batches.at(-1)!.push(token);
    size += token.length + 3;
  }
  let left = budget?.left ?? Infinity;
  if (budget && batches.length > left) budget.onWait(batches.length, left, (batches.length - left) * (budget.refillMs + REFILL_SLACK_MS));
  let found = 0;
  for (const batch of batches) {
    if (left > 0) left--; else await budget!.sleep(budget!.refillMs + REFILL_SLACK_MS);
    for (const i of await ask(batch)) found += counts.get(batch[i]!) ?? 0;
  }
  // 字段送給服務一起比對，回來的只有命中的字段：這邊不知道是哪個檔，hits 留空（找到時看 found）。
  return { found, files: files.files, unread: files.unread + (lines === undefined ? 1 : 0), processes, hits: [], unreadPaths: files.unreadPaths };
}
