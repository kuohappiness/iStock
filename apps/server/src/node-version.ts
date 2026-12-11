// 伺服器用的 Node 版本要在 package.json 的 engines.node 範圍裡（骨架回顧改善 6，S8）：CI、測試、套件檢查驗的都是 toolchain 固定的那一版，
// 用別的版本跑，行為可能不一樣（PR #119 那次當掉就是 Node 23～24 才有的問題），所以版本不對就不啟動、說原因。
// 這一支不引用任何套件、也不用 node: 以外的東西：main.ts 第一個載入它，在載入其他程式之前就查（套件沒裝時也照樣說得出原因）。
// 直接執行 .ts 要 Node 22.18 以上：更舊的 Node 連這一支都載不了，只會有 Node 自己的錯誤（一樣起不來）。
// 直接執行（node apps/server/src/node-version.ts）：版本對 exit 0、不印；不對在標準錯誤印原因、exit 3。
// 一鍵啟動與一鍵更新用服務設定裡的那個 node 跑它，先知道服務起不起得來（tools/windows-service.mjs）。
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 版本不對時的結束代碼（參數錯是 2）。 */
export const WRONG_NODE_EXIT = 3;

const VERSION = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;
const COMPARATOR = /^(>=|<=|>|<|=)?v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})$|^(>=|<=|>|<|=)?v?(\d{1,4})$/;

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  return 0;
}

/**
 * 版本在不在範圍裡；範圍只認空白隔開的比較（>=26.13.1 <27 這種，全部都要成立），看不懂就算不在（往不啟動的方向）。
 * 只寫主版本的（<27）當成 27.0.0。
 * @returns 不在範圍時給人看的一句；在範圍裡是 undefined
 */
export function nodeVersionProblem(version: string, range: string | undefined): string | undefined {
  const v = VERSION.exec(version);
  if (!v) return `看不懂這個 Node 的版本（${version.slice(0, 40)}）`;
  const have = [Number(v[1]), Number(v[2]), Number(v[3])];
  const parts = (range ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length || parts.length > 4) return `package.json 的 engines.node 看不懂（${(range ?? '沒寫').slice(0, 40)}）`;
  for (const part of parts) {
    const m = COMPARATOR.exec(part);
    if (!m) return `package.json 的 engines.node 看不懂（${(range ?? '').slice(0, 40)}）`;
    const op = m[1] ?? m[5] ?? '=';
    const want = m[2] !== undefined ? [Number(m[2]), Number(m[3]), Number(m[4])] : [Number(m[6]), 0, 0];
    const c = compare(have, want);
    const ok = op === '>=' ? c >= 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : op === '<' ? c < 0 : c === 0;
    if (!ok) return `iStock 的伺服器要 Node ${parts.join(' ')}，現在是 ${have.join('.')}`;
  }
  return undefined;
}

/** repo 根目錄的 package.json 的 engines.node；讀不到是 undefined（nodeVersionProblem 會當成看不懂）。 */
export function engineRange(): string | undefined {
  try {
    const json = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { engines?: { node?: unknown } };
    return typeof json.engines?.node === 'string' ? json.engines.node : undefined;
  } catch {
    return undefined;
  }
}

/** 這個程序的 Node 不對時給人看的完整說明（含怎麼修）；對的話是 undefined。不帶路徑。 */
export function currentNodeProblem(): string | undefined {
  const problem = nodeVersionProblem(process.versions.node, engineRange());
  if (!problem) return undefined;
  return `${problem}：沒有啟動。` +
    '裝成 Windows 服務的，照安裝說明第 12 步用系統管理員身分在 repo 的資料夾跑 installer\\dev-service.ps1 -Name istock -Update，' +
    '服務就改用 repo 固定的 Node（tools/toolchain.json），再啟動服務；自己開視窗跑的，照安裝說明第 10 步先把固定版本的 Node 接進 PATH。';
}

function runDirectly(): boolean {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) {
  const problem = currentNodeProblem();
  if (problem) console.error(problem);
  process.exitCode = problem ? WRONG_NODE_EXIT : 0;
}
