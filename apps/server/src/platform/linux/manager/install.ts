// 把下載好的一版裝到可以跑（docs/tasks/linux-host.md 3.3）：接好 repo 自己的套件、下載伺服器用到的外部套件、請 builder 打包網頁 App。
// 伺服器跑的程式沒有一行經過 builder：原始碼直接從 GitHub 來，外部套件照鎖檔的雜湊核對，都不執行安裝時的腳本。
// builder 給的只有網頁的檔，照不信任的資料檢查（路徑、大小、個數），放進 apps/web/dist 給伺服器送出去。
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { parseObject, readUntrusted, writeAtomic } from './files.ts';

export const COMMIT = /^[0-9a-f]{40}$/;
/** 裝好的記號：有它才算這一版可以用。 */
export const READY = '.istock-ready';
const REGISTRY = 'https://registry.npmjs.org';
/** 網頁 App 打包後約 2 MB、四十幾個檔；上限放寬幾倍，但不能大到讀進來就把記憶體用完（管家和伺服器在同一個容器）。 */
export const WEB_MAX_BYTES = 16 * 1024 * 1024;
const WEB_MAX_FILES = 2000;
const RESULT_MAX_BYTES = 4096;
/** builder 自己的上限是 1 小時（start/builder.mjs），加上下載。 */
export const BUILD_LIMIT_MS = 75 * 60_000;

export class InstallError extends Error {}

export interface InstallOptions {
  /** 這一版的資料夾（原始碼已經解開）。 */
  dir: string;
  commit: string;
  /** 放要求的資料夾（builder 只讀）。 */
  ask: string;
  /** builder 放結果的資料夾（這邊只讀）。 */
  build: string;
  log(text: string): void;
  signal: AbortSignal;
  /** 多久看一次 builder 做好了沒。 */
  pollMs?: number;
  /** 等 builder 最久多久。 */
  buildLimitMs?: number;
  /** 下載一個外部套件的壓縮檔（測試換掉）。 */
  download?: (url: string, signal: AbortSignal) => Promise<Buffer>;
}

async function downloadBytes(url: string, signal: AbortSignal): Promise<Buffer> {
  const answer = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]) });
  if (!answer.ok) throw new InstallError(`下載套件失敗：HTTP ${answer.status}`);
  return Buffer.from(await answer.arrayBuffer());
}

interface Workspace { dir: string; dependencies: Record<string, string> }

/** repo 自己的套件：名稱 → 資料夾與相依。 */
function workspaces(repo: string): Map<string, Workspace> {
  const found = new Map<string, Workspace>();
  for (const group of ['apps', 'packages', 'adapters', 'modules']) {
    for (const name of readdirSync(join(repo, group))) {
      const file = join(repo, group, name, 'package.json');
      if (!existsSync(file)) continue;
      const json = JSON.parse(readFileSync(file, 'utf8')) as { name: string; dependencies?: Record<string, string> };
      if (!/^@istock\/[a-z0-9-]+$/.test(json.name)) throw new InstallError('repo 裡有一個套件的名稱不對');
      found.set(json.name, { dir: join(repo, group, name), dependencies: json.dependencies ?? {} });
    }
  }
  return found;
}

export interface ExternalPackage { name: string; version: string; integrity: string }

/**
 * 伺服器（與它用到的 repo 套件）要的外部套件，版本與雜湊照鎖檔。外部套件自己不能再有相依：現在只有 zod，
 * 有的話就說裝不了，不默默少裝（tests/manager.test.ts 拿真的鎖檔查，換套件時 CI 就會看到）。
 */
export function externalPackages(repo: string): ExternalPackage[] {
  const known = workspaces(repo);
  const lock = readFileSync(join(repo, 'pnpm-lock.yaml'), 'utf8').replaceAll('\r\n', '\n');
  const wanted = new Map<string, string>();
  const seen = new Set<string>();
  const queue = ['@istock/server'];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (seen.has(name)) continue;
    seen.add(name);
    const pkg = known.get(name);
    if (!pkg) throw new InstallError(`repo 裡找不到套件 ${name}`);
    for (const [dependency, version] of Object.entries(pkg.dependencies)) {
      if (known.has(dependency)) queue.push(dependency);
      else if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(dependency) || !/^\d+\.\d+\.\d+[a-z0-9.-]*$/.test(version)) throw new InstallError('有一個外部套件的名稱或版本不對');
      else wanted.set(dependency, version);
    }
  }
  return [...wanted].map(([name, version]) => {
    const key = `${name.startsWith('@') ? `'${name}@${version}'` : `${name}@${version}`}:`;
    const integrity = lock.split(`\n  ${key}\n    resolution: {integrity: `)[1]?.split(/[,}]/)[0];
    if (!integrity || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw new InstallError(`鎖檔裡沒有 ${name} 的雜湊`);
    if (!lock.includes(`\n  ${key} {}\n`)) throw new InstallError(`${name} 還要別的套件，這裡裝不了`);
    return { name, version, integrity };
  });
}

/** 接好 node_modules：repo 自己的套件用捷徑，外部套件下載、核對雜湊、解開。每次從頭做，上次做到一半的不留。 */
async function installPackages(options: InstallOptions): Promise<void> {
  const modules = join(options.dir, 'node_modules');
  rmSync(modules, { recursive: true, force: true });
  mkdirSync(join(modules, '@istock'), { recursive: true });
  for (const [name, { dir }] of workspaces(options.dir)) {
    const link = join(modules, name);
    symlinkSync(relative(dirname(link), dir), link);
  }
  for (const { name, version, integrity } of externalPackages(options.dir)) {
    const url = `${REGISTRY}/${name}/-/${name.split('/').at(-1)}-${version}.tgz`;
    const bytes = await (options.download ?? downloadBytes)(url, options.signal);
    if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity) throw new InstallError(`下載的 ${name} 和鎖檔的雜湊不一樣`);
    const target = join(modules, name);
    mkdirSync(target, { recursive: true });
    const archive = join(modules, '.package.tgz');
    writeFileSync(archive, bytes);
    execFileSync('tar', ['-xzf', archive, '-C', target, '--strip-components=1', '--no-same-owner'], { stdio: ['ignore', 'ignore', 'pipe'] });
    rmSync(archive);
  }
}

export interface WebFile { path: string; data: Buffer }

/** 網頁的檔的路徑：每一段都是平常的檔名，不能往上層走。 */
const WEB_PATH = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** builder 打包好的那一個檔：格式、個數、路徑、內容都對才收，有一個不對就整份不要。 */
export function parseWeb(text: string | undefined): WebFile[] {
  const files = parseObject(text)?.files;
  if (!Array.isArray(files) || files.length === 0 || files.length > WEB_MAX_FILES) throw new InstallError('打包的結果看不懂');
  const seen = new Set<string>();
  const parsed = files.map((file: unknown) => {
    const { path, data } = (file ?? {}) as { path?: unknown; data?: unknown };
    if (typeof path !== 'string' || path.length > 200 || !WEB_PATH.test(path) || typeof data !== 'string' || seen.has(path)) throw new InstallError('打包的結果裡有不該有的檔');
    seen.add(path);
    return { path, data: Buffer.from(data, 'base64') };
  });
  if (!seen.has('index.html')) throw new InstallError('打包的結果裡沒有網頁');
  return parsed;
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason as Error); return; }
  const stop = () => { clearTimeout(timer); reject(signal.reason as Error); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});

/**
 * 請 builder 打包這一版的網頁 App，等到有結果。要求寫在硬碟上：容器中途重開時接著等同一個，不重做；上一次失敗的才發新的要求。
 */
async function buildWeb(options: InstallOptions): Promise<void> {
  const requestFile = join(options.ask, 'build.json');
  const answer = () => {
    const result = parseObject(readUntrusted(join(options.build, 'result.json'), RESULT_MAX_BYTES));
    return result?.id === id ? result : undefined;
  };
  const before = parseObject(readUntrusted(requestFile, RESULT_MAX_BYTES));
  let id = before?.commit === options.commit && typeof before.id === 'string' ? before.id : undefined;
  const ask = () => {
    id = randomUUID();
    // builder 是另一個帳號，要讀得到。
    writeAtomic(requestFile, JSON.stringify({ id, commit: options.commit }), 0o644);
  };
  if (id === undefined || answer()?.ok === false) ask();
  options.log('請 builder 打包網頁 App（第一次約幾分鐘，慢的主機久一點）');
  const deadline = performance.now() + (options.buildLimitMs ?? BUILD_LIMIT_MS);
  for (;;) {
    const result = answer();
    if (result?.ok === true) break;
    if (result) throw new InstallError(`網頁 App 沒有打包成功（${typeof result.step === 'string' && /^[a-z]{1,20}$/.test(result.step) ? result.step : '不明的步驟'}），原因看 builder 的記錄`);
    if (performance.now() > deadline) throw new InstallError('等不到 builder 的結果：看它的容器有沒有在跑');
    await sleep(options.pollMs ?? 2000, options.signal);
  }
  let files: WebFile[];
  try { files = parseWeb(readUntrusted(join(options.build, `web-${options.commit}.json`), WEB_MAX_BYTES)); } catch (error) {
    // 說做好了、檔卻不能用：請它重做，下次再試時等新的，不會一直讀同一個壞的。
    ask();
    throw error;
  }
  const dist = join(options.dir, 'apps', 'web', 'dist');
  rmSync(dist, { recursive: true, force: true });
  for (const { path, data } of files) {
    const target = join(dist, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

export const isReady = (dir: string) => existsSync(join(dir, READY));

/** 裝到可以跑；已經裝好就什麼都不做。失敗丟出錯誤，記號不會放上去。 */
export async function prepareVersion(options: InstallOptions): Promise<void> {
  if (isReady(options.dir)) return;
  options.log(`準備 ${options.commit.slice(0, 7)}`);
  await installPackages(options);
  await buildWeb(options);
  // 記號放上去之後就不再查：先把前面的檔真的寫進硬碟，剛好停電也不會有記號卻少了檔。
  execFileSync('sync', ['-f', options.dir]);
  writeAtomic(join(options.dir, READY), '');
}
