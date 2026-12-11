// 固定版本的 Node 與 pnpm（D-004 第 8 點、docs/tasks/skeleton.md 第 0 段）：照 tools/toolchain.json 的網址下載，
// 用裡面寫死的 SHA-256 核對，對了才裝進使用者的快取資料夾（~/.cache/istock/toolchain/）。
// 雜湊只信 repo 裡這份，不去抓官方的雜湊清單：能換掉檔案的人也換得掉清單。pnpm 12 是單一的原生程式，直接下載它
// （@pnpm/exe.<平台>），不經過 npm 上的 pnpm 套件：那個套件安裝時要跑腳本、執行時可能自己再下載一次。
// 雲端開場（.claude/hooks/cloud-setup.mjs）與 CI（.github/workflows/check.yml，Linux 與 Windows）共用。只用 Node 內建的模組與系統的 curl、tar，Node 18 以上直接跑。
// 用法：
//   node tools/toolchain.mjs install node pnpm   裝好（已裝好就沿用）；每個工具在標準輸出印一行 bin 資料夾（CI 接到 $GITHUB_PATH），經過寫在標準錯誤
// 改版本：toolchain.json 的版本、網址、SHA-256 一起改（自己下載算一次，再和官方公布的值對一次；npm 套件比對登錄處的 integrity），
// package.json 的 packageManager 與 engines.node 的下限跟著改（伺服器只在 engines.node 裡啟動，服務的 Node 不在範圍裡時一鍵更新會提醒換）；新版本要發佈滿 pnpm-workspace.yaml 的 minimumReleaseAge 才換。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MARK = '.istock-verified';

export const platformKey = () => `${process.platform}-${process.arch}`;

/** tools/toolchain.json（測試可以給另一個資料夾）。 */
export function loadToolchain(dir = HERE) {
  return JSON.parse(readFileSync(join(dir, 'toolchain.json'), 'utf8'));
}

/** 一個工具在這個平台的下載資訊與安裝位置；toolchain.json 沒寫這個平台就丟出錯誤。主程式是 bin 資料夾裡叫 main（預設是工具名稱）的檔。 */
export function toolSpec(name, { toolchain = loadToolchain(), home = homedir() } = {}) {
  const tool = toolchain[name];
  if (!tool) throw new Error(`tools/toolchain.json 沒有 ${name}`);
  const file = tool.files?.[platformKey()];
  if (!file) throw new Error(`tools/toolchain.json 沒有 ${name} 在 ${platformKey()} 的檔`);
  if (!/^[0-9a-f]{64}$/.test(file.sha256 ?? '')) throw new Error(`tools/toolchain.json 裡 ${name} 的 sha256 不是 64 個小寫的十六進位字`);
  const dir = join(home, '.cache', 'istock', 'toolchain', `${name}-${tool.version}-${platformKey()}`);
  const bin = resolve(dir, file.bin ?? '.');
  return { name, version: tool.version, ...file, dir, bin, program: join(bin, file.main ?? name) };
}

/** 標記檔記下裝的是哪一個檔、怎麼解開的：toolchain.json 的這幾欄任何一個變了，就不算裝好。 */
const markOf = (spec) => JSON.stringify({ url: spec.url, sha256: spec.sha256, strip: spec.strip ?? 0, bin: spec.bin, program: spec.program });

/** 已經核對過、裝好的 bin 資料夾；沒裝、主程式不在，或裝的不是 toolchain.json 現在寫的那個檔時是 undefined。 */
export function installedBin(name, options) {
  const spec = toolSpec(name, options);
  try {
    if (readFileSync(join(spec.dir, MARK), 'utf8').trim() === markOf(spec) && existsSync(spec.program)) return spec.bin;
  } catch { /* 沒裝過 */ }
  return undefined;
}

export const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** 子程序失敗時給人看的一句：自己寫是哪一步，加上它錯誤輸出的最後一行；不帶指令列（裡面有本機的路徑）。 */
function stepError(step, error) {
  if (error.code === 'ETIMEDOUT' || error.signal === 'SIGTERM') return new Error(`${step}逾時`);
  const last = String(error.stderr ?? '').trim().split('\n').at(-1)?.slice(-200);
  return new Error(last ? `${step}失敗：${last}` : `${step}失敗（${error.code ?? `exit ${error.status}`}）`);
}

/**
 * 裝一個工具：已裝好就沿用；不然下載、核對雜湊、解開，主程式在才放到安裝位置（中途失敗不留下半套）。
 * 雜湊對不上時刪掉下載的檔、不安裝，丟出錯誤。
 * @param {{ toolchain?: object, home?: string, deadline?: number }} options deadline：最晚幾點要做完（Date.now() 的毫秒），
 *   下載與解開都用剩下的時間當時限，時間不夠就不開始（雲端開場的 hook 有時限，逾時會被整支砍掉、什麼都沒說）
 * @returns {{ bin: string, note: string }}
 */
export function install(name, options = {}) {
  const spec = toolSpec(name, options);
  const ready = installedBin(name, options);
  if (ready) return { bin: ready, note: `${name} ${spec.version} 已裝好，沿用` };
  const deadline = options.deadline ?? Date.now() + 600_000;
  const left = (step) => {
    const ms = deadline - Date.now();
    if (ms < 5_000) throw new Error(`${name} ${spec.version} 沒有${step}：時間不夠`);
    return ms;
  };
  mkdirSync(dirname(spec.dir), { recursive: true });
  const archive = `${spec.dir}.download-${process.pid}`;
  const staging = `${spec.dir}.staging-${process.pid}`;
  try {
    const ms = left('下載');
    try {
      execFileSync('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '20', '--max-time', String(Math.floor(ms / 1000)), '-o', archive, spec.url], {
        stdio: ['ignore', 'ignore', 'pipe'], timeout: ms,
      });
    } catch (error) { throw stepError(`下載 ${name} ${spec.version} `, error); }
    if (sha256(archive) !== spec.sha256) throw new Error(`${name} ${spec.version} 下載的檔雜湊對不上 tools/toolchain.json，沒有安裝（可能被換過，或網址錯了）`);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    try {
      // -xf 讓 tar 自己認壓縮格式：Linux 的 GNU tar 解 .tar.gz；Windows 內建的 tar（bsdtar）也解得開 Node 的 .zip。
      // Windows 指定系統資料夾裡的那支：PATH 上可能先找到 Git 附的 GNU tar，它不解 .zip。
      const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
      execFileSync(tar, ['-xf', archive, '-C', staging, `--strip-components=${spec.strip ?? 0}`], { stdio: ['ignore', 'ignore', 'pipe'], timeout: left('解開') });
    } catch (error) { throw stepError(`解開 ${name} ${spec.version} `, error); }
    if (!existsSync(join(staging, relative(spec.dir, spec.program)))) throw new Error(`${name} ${spec.version} 解開後找不到主程式，沒有安裝（toolchain.json 的 strip、bin 或 main 不對）`);
    writeFileSync(join(staging, MARK), `${markOf(spec)}\n`);
    rmSync(spec.dir, { recursive: true, force: true });
    renameSync(staging, spec.dir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(archive, { force: true });
  }
  return { bin: spec.bin, note: `${name} ${spec.version} 下載、核對雜湊後裝好` };
}

/**
 * 鎖檔的主體：pnpm 12 在 pnpm-lock.yaml 最前面另放一份 pnpm 自己的鎖（開頭是 ---，到下一個 --- 為止），
 * node_modules/.pnpm/lock.yaml 只抄後面的主體。換行一律當 LF 比。
 */
export function lockBody(text) {
  const lf = text.replace(/\r\n/g, '\n');
  if (!lf.startsWith('---\n')) return lf;
  const end = lf.indexOf('\n---\n', 3);
  return end < 0 ? lf : lf.slice(end + 5);
}

/**
 * 裝好的套件和鎖檔對不對得上（比內容，不比修改時間：pnpm 安裝時把鎖檔的主體抄一份到 node_modules/.pnpm/lock.yaml）。
 * @param {{ root: string, lockfile?: string }} options lockfile 是要比的鎖檔內容（提交前的檢查給暫存區的版本），沒給就讀工作樹的
 * @returns {'no-lockfile' | 'no-packages' | 'not-installed' | 'current' | 'stale'}
 *   no-packages：鎖檔裡沒有任何相依、也沒有裝過，沒東西要裝；not-installed：有相依但從沒裝過；stale：裝的和鎖檔不同，要重新安裝
 */
export function installState({ root, lockfile }) {
  if (lockfile === undefined) {
    try { lockfile = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'); } catch { return 'no-lockfile'; }
  }
  let installed;
  try { installed = readFileSync(join(root, 'node_modules', '.pnpm', 'lock.yaml'), 'utf8'); } catch { /* 沒裝過 */ }
  const body = lockBody(lockfile);
  // 沒有外部套件、只有 workspace 之間的相依（workspace:*）時也要裝：pnpm 要建套件之間的連結。
  if (installed === undefined) return /^packages:|^ {4}(?:dependencies|devDependencies|optionalDependencies):/m.test(body) ? 'not-installed' : 'no-packages';
  return installed.replace(/\r\n/g, '\n') === body ? 'current' : 'stale';
}

function main(argv) {
  const [command, ...names] = argv;
  if (command !== 'install' || !names.length) {
    console.error('用法：node tools/toolchain.mjs install node pnpm');
    return 1;
  }
  for (const name of names) {
    try {
      const { bin, note } = install(name);
      console.error(note);
      console.log(bin);
    } catch (error) {
      console.error(error.message);
      return 1;
    }
  }
  return 0;
}

/** 直接執行時才跑 main：經符號連結或 junction 執行時，兩邊都換成真正的路徑再比（和 tools/leak-scan.mjs 一樣）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
