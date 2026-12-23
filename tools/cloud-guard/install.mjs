// 替 Gemini 的雲端裝 git、gh 的外層腳本（docs/agents/hooks-and-tools.md〈Gemini 雲端的外層腳本〉）。
// 用法：
//   node tools/cloud-guard/install.mjs            裝，或更新到 origin/main 的規則；可以重跑
//   node tools/cloud-guard/install.mjs --status   看裝了沒、有沒有在用
//   node tools/cloud-guard/install.mjs --remove   移除
//   … --ref origin/<分支>                          只有 origin/main 還沒有外層腳本時才收（合併前在測試倉庫實測用）
// 做的事：
// - 從 origin/main 取規則放進家目錄的 .istock-guard/app/，不用工作樹裡的那一份：免得先改規則再下指令。
// - 在 .istock-guard/bin/ 放 git、gh（有裝的話加 curl、wget）的小腳本，把那個資料夾寫進 shell 開場檔的 PATH 最前面。
// - 這個 repo 設 core.hooksPath 與提交者名稱 Gemini。
// - 記下這個環境本來就有的連線設定（登入程式、代理）：雲端靠它們連 GitHub，之後多出來的才擋。重跑不重記。
// 只用 Node 內建的模組，Node 20 以上直接跑。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HTTP_TOOLS, TOOLS, binDir, findOnPath, guardHome, needsGuard, readManifest, shellGuardProblem } from './paths.mjs';

const MAIN = 'refs/remotes/origin/main';
const SENTINEL = 'tools/cloud-guard/install.mjs';
const RC_MARK = '# istock-guard';
const RC_LINE = `export PATH="$HOME/.istock-guard/bin:$PATH" ${RC_MARK}`;
const RC_FILES = ['.bashrc', '.profile', '.bash_profile', '.bash_login', '.zshenv'];
/** 沒有也要建的：非登入與登入的 bash 各讀一個。其他的有才加，免得多一個 .bash_profile 蓋過 .profile。 */
const RC_CREATE = new Set(['.bashrc', '.profile']);
const NAME = 'Gemini';
const EMAIL = 'noreply@github.com';
const NOREPLY = /^(noreply@github\.com|[^@\s]+@users\.noreply\.github\.com)$/i;

class Stop extends Error {}

const home = guardHome();
const realGit = findOnPath('git', { skip: binDir(home) });
/** 真的 git 用的環境：PATH 去掉外層腳本。 */
const env = { ...process.env, PATH: (process.env.PATH ?? '').split(delimiter).filter((dir) => dir && resolve(dir) !== binDir(home)).join(delimiter) };
const git = (args, options = {}) => execFileSync(realGit, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26, env, ...options });
const quiet = (args, options) => { try { return git(args, options); } catch { return undefined; } };

/** shell 開場檔：加在最前面，因為 .bashrc 常在開頭就對非互動的 shell 結束。 */
function writeRc(add) {
  for (const name of RC_FILES) {
    const path = join(process.env.HOME || homedir(), name);
    const old = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    if (old === undefined && !(add && RC_CREATE.has(name))) continue;
    const rest = (old ?? '').split('\n').filter((line) => !(line.startsWith('export PATH=') && line.endsWith(RC_MARK))).join('\n');
    const next = add ? `${RC_LINE}\n${rest}` : rest;
    if (next !== old) writeFileSync(path, next);
  }
}

/** 規則從哪個版本取：origin/main 有就一定用它。 */
function pickRef(top, wanted) {
  const has = (ref) => quiet(['cat-file', '-e', `${ref}:${SENTINEL}`], { cwd: top }) !== undefined;
  if (has(MAIN)) {
    if (wanted) throw new Stop('origin/main 已經有外層腳本，規則只從 origin/main 取，不收 --ref');
    return MAIN;
  }
  if (!wanted) throw new Stop('origin/main 沒有外層腳本（tools/cloud-guard/）');
  const ref = `refs/remotes/${wanted.replace(/^refs\/remotes\//, '')}`;
  if (!/^refs\/remotes\/origin\/[\w./-]+$/.test(ref) || !has(ref)) throw new Stop('--ref 要是 origin/ 開頭、裡面有外層腳本的分支');
  return ref;
}

/** 把 commit 裡的檔照原樣取到 dir，回傳 路徑 → '模式 物件編號'。 */
function extract(top, commit, paths, dir) {
  const files = {};
  for (const entry of git(['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...paths], { cwd: top }).split('\0').filter(Boolean)) {
    const at = entry.indexOf('\t');
    const [mode, type, oid] = entry.slice(0, at).split(' ');
    const path = entry.slice(at + 1);
    if (type !== 'blob' || mode === '120000') throw new Stop(`規則裡有不是一般檔的東西：${path}`);
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), git(['cat-file', 'blob', oid], { cwd: top, encoding: 'buffer' }));
    chmodSync(join(dir, path), mode === '100755' ? 0o755 : 0o644);
    files[path] = `${mode} ${oid}`;
  }
  return files;
}

async function install(wanted) {
  if (!needsGuard()) throw new Stop('這裡不用裝：Claude 有自己的 hook，GitHub Actions、Windows 與 Mac 不走外層腳本');
  const real = Object.fromEntries([...TOOLS, ...HTTP_TOOLS].map((name) => [name, findOnPath(name, { skip: binDir(home) })]).filter(([, path]) => path));
  if (TOOLS.some((name) => !real[name])) throw new Stop('找不到 git 或 gh');
  const top = quiet(['rev-parse', '--show-toplevel'])?.trim();
  if (!top) throw new Stop('在 repo 的資料夾裡跑');
  const fetched = quiet(['fetch', '--quiet', 'origin'], { cwd: top, timeout: 120_000 }) !== undefined;
  const ref = pickRef(top, wanted);
  const commit = git(['rev-parse', ref], { cwd: top }).trim();

  // 先放進新的資料夾，都好了才換過去。要取哪些檔、連線設定怎麼判斷，都問剛取出來的那一版，不問工作樹。
  const next = join(home, 'app.new');
  rmSync(next, { recursive: true, force: true });
  extract(top, commit, ['tools/cloud-guard'], next);
  const { APP } = await import(pathToFileURL(join(next, 'tools/cloud-guard/paths.mjs')));
  const files = extract(top, commit, APP, next);
  const { baseline } = await import(pathToFileURL(join(next, 'tools/cloud-guard/rules.mjs')));
  process.env.PATH = env.PATH;
  const kept = readManifest(home)?.baseline ?? baseline(top);
  const manifest = { ref, commit, top, files, baseline: kept, real };
  manifest.id = createHash('sha256').update(JSON.stringify(manifest)).digest('hex').slice(0, 32);

  const bin = join(home, 'bin.new');
  rmSync(bin, { recursive: true, force: true });
  mkdirSync(bin);
  const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;
  for (const tool of Object.keys(real)) {
    const path = join(bin, tool);
    writeFileSync(path, `#!/bin/sh\n# iStock 的外層腳本：先檢查再叫真的 ${tool}（repo 的 tools/cloud-guard/）。\nexec ${quote(process.execPath)} ${quote(join(home, 'app/tools/cloud-guard/run.mjs'))} ${tool} "$@"\n`);
    chmodSync(path, 0o755);
  }
  // 小腳本最後才換：前面哪一步停掉，舊的都還在 PATH 上，規則對不起來就擋，不會變成沒有檢查。
  rmSync(join(home, 'app'), { recursive: true, force: true });
  renameSync(next, join(home, 'app'));
  writeFileSync(join(home, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  mkdirSync(binDir(home), { recursive: true });
  // 一支一支蓋過去，不先刪：中途停掉，PATH 上也一直有外層腳本。
  for (const tool of Object.keys(real)) renameSync(join(bin, tool), join(binDir(home), tool));
  for (const name of readdirSync(binDir(home))) if (!Object.hasOwn(real, name)) rmSync(join(binDir(home), name), { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  writeRc(true);

  git(['config', 'core.hooksPath', '.githooks'], { cwd: top });
  git(['config', 'user.name', NAME], { cwd: top });
  // 帳號原本就用 noreply 信箱的話留著，不然換成 GitHub 的。
  if (!NOREPLY.test(quiet(['config', 'user.email'], { cwd: top })?.trim() ?? '')) git(['config', 'user.email', EMAIL], { cwd: top });

  console.log(`裝好了：${Object.keys(real).join('、')} 的外層腳本，規則取自 ${ref.replace('refs/remotes/', '')} 的 ${commit.slice(0, 7)}${fetched ? '' : '（這次連不上 GitHub，用的是上次抓到的）'}。`);
  console.log(`這個 repo 的提交者名稱設成 ${NAME}，提交前的檢查（core.hooksPath）設好了。`);
  if (kept.length) console.log(`這個環境本來就有的連線設定，照樣放行：${[...new Set(kept.map((entry) => entry.what))].join('；')}。`);
  console.log('開一個新的指令才會生效：command -v git gh 都要指到 .istock-guard/bin。');
}

function status() {
  const manifest = readManifest(home);
  if (!manifest) throw new Stop('還沒裝');
  console.log(`裝了：規則取自 ${manifest.ref.replace('refs/remotes/', '')} 的 ${manifest.commit.slice(0, 7)}`);
  const problem = shellGuardProblem();
  if (problem) throw new Stop(problem);
  console.log('在用：這個 shell 的 git、gh 都會走到外層腳本');
}

function remove() {
  writeRc(false);
  rmSync(home, { recursive: true, force: true });
  console.log('拿掉了。這個 repo 的 core.hooksPath 與提交者名稱留著。');
}

const args = process.argv.slice(2);
try {
  if (args[0] === '--status' && args.length === 1) status();
  else if (args[0] === '--remove' && args.length === 1) remove();
  else if (!args.length) await install();
  else if (args[0] === '--ref' && args.length === 2) await install(args[1]);
  else throw new Stop('用法：node tools/cloud-guard/install.mjs [--status | --remove | --ref origin/<分支>]');
} catch (error) {
  // 出錯的原文可能帶著網址或憑證，只留種類。
  console.error(error instanceof Stop ? `沒有做完：${error.message}。` : `沒有做完，出錯了（${error?.name ?? '不明'}${error?.status ? `，exit ${error.status}` : ''}）。`);
  process.exitCode = 1;
}
