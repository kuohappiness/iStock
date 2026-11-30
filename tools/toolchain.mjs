// 固定版本的 Node 與 pnpm（D-004 第 8 點、docs/tasks/skeleton.md 第 0 段）：照 tools/toolchain.json 的網址下載，
// 用裡面寫死的 SHA-256 核對，對了才裝進使用者的快取資料夾（~/.cache/istock/toolchain/）。
// 雜湊只信 repo 裡這份，不去抓官方的雜湊清單：能換掉檔案的人也換得掉清單。pnpm 12 是單一的原生程式，直接下載它
// （@pnpm/exe.<平台>），不經過 npm 上的 pnpm 套件：那個套件安裝時要跑腳本、執行時可能自己再下載一次。
// 雲端開場（.claude/hooks/cloud-setup.mjs）與 CI（.github/workflows/check.yml）共用。只用 Node 內建的模組與系統的 curl、tar，Node 18 以上直接跑。
// 用法：
//   node tools/toolchain.mjs install node pnpm   裝好（已裝好就沿用）；每個工具在標準輸出印一行 bin 資料夾（CI 接到 $GITHUB_PATH），經過寫在標準錯誤
// 改版本：toolchain.json 的版本、網址、SHA-256 一起改（自己下載算一次，再和官方公布的值對一次；npm 套件比對登錄處的 integrity），
// package.json 的 packageManager 跟著改；新版本要發佈滿 pnpm-workspace.yaml 的 minimumReleaseAge 才換。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MARK = '.istock-verified';

export const platformKey = () => `${process.platform}-${process.arch}`;

/** tools/toolchain.json（測試可以給另一個資料夾）。 */
export function loadToolchain(dir = HERE) {
  return JSON.parse(readFileSync(join(dir, 'toolchain.json'), 'utf8'));
}

/** 一個工具在這個平台的下載資訊與安裝位置；toolchain.json 沒寫這個平台就丟出錯誤。 */
export function toolSpec(name, { toolchain = loadToolchain(), home = homedir() } = {}) {
  const tool = toolchain[name];
  if (!tool) throw new Error(`tools/toolchain.json 沒有 ${name}`);
  const file = tool.files?.[platformKey()];
  if (!file) throw new Error(`tools/toolchain.json 沒有 ${name} 在 ${platformKey()} 的檔`);
  if (!/^[0-9a-f]{64}$/.test(file.sha256 ?? '')) throw new Error(`tools/toolchain.json 裡 ${name} 的 sha256 不是 64 個小寫的十六進位字`);
  const dir = join(home, '.cache', 'istock', 'toolchain', `${name}-${tool.version}-${platformKey()}`);
  return { name, version: tool.version, ...file, dir, bin: resolve(dir, file.bin ?? '.') };
}

/** 已經核對過、裝好的 bin 資料夾；沒裝或裝的不是 toolchain.json 現在寫的那個檔時是 undefined。 */
export function installedBin(name, options) {
  const spec = toolSpec(name, options);
  try {
    const mark = JSON.parse(readFileSync(join(spec.dir, MARK), 'utf8'));
    if (mark.sha256 === spec.sha256 && mark.url === spec.url && existsSync(spec.bin)) return spec.bin;
  } catch { /* 沒裝過 */ }
  return undefined;
}

export const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/**
 * 裝一個工具：已裝好就沿用；不然下載、核對雜湊、解開，最後才放到安裝位置（中途失敗不留下半套）。
 * 雜湊對不上時刪掉下載的檔、不安裝，丟出錯誤。
 * @returns {{ bin: string, note: string }}
 */
export function install(name, options = {}) {
  const spec = toolSpec(name, options);
  const ready = installedBin(name, options);
  if (ready) return { bin: ready, note: `${name} ${spec.version} 已裝好，沿用` };
  mkdirSync(dirname(spec.dir), { recursive: true });
  const archive = `${spec.dir}.download-${process.pid}`;
  const staging = `${spec.dir}.staging-${process.pid}`;
  try {
    execFileSync('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '20', '--max-time', '300', '-o', archive, spec.url], {
      stdio: ['ignore', 'ignore', 'pipe'], timeout: 330_000,
    });
    const actual = sha256(archive);
    if (actual !== spec.sha256) throw new Error(`${name} ${spec.version} 下載的檔雜湊對不上 tools/toolchain.json，沒有安裝（可能被換過，或網址錯了）`);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    execFileSync('tar', ['-xzf', archive, '-C', staging, `--strip-components=${spec.strip ?? 0}`], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000 });
    writeFileSync(join(staging, MARK), `${JSON.stringify({ sha256: spec.sha256, url: spec.url })}\n`);
    rmSync(spec.dir, { recursive: true, force: true });
    renameSync(staging, spec.dir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    const detail = error.stderr ? String(error.stderr).trim().slice(-200) : '';
    throw new Error(detail ? `${error.message.split('\n')[0]}：${detail}` : error.message);
  } finally {
    rmSync(archive, { force: true });
  }
  if (!existsSync(spec.bin)) throw new Error(`${name} ${spec.version} 解開後找不到 ${spec.bin}`);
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
 *   no-packages：鎖檔裡沒有任何套件、也沒有裝過，沒東西要裝；not-installed：有套件但從沒裝過；stale：裝的和鎖檔不同，要重新安裝
 */
export function installState({ root, lockfile }) {
  if (lockfile === undefined) {
    try { lockfile = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'); } catch { return 'no-lockfile'; }
  }
  let installed;
  try { installed = readFileSync(join(root, 'node_modules', '.pnpm', 'lock.yaml'), 'utf8'); } catch { /* 沒裝過 */ }
  const body = lockBody(lockfile);
  if (installed === undefined) return /^packages:/m.test(body) ? 'not-installed' : 'no-packages';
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
