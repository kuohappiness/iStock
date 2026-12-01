// 台新 Nova 的 Node.js SDK 探針（docs/tasks/skeleton.md 6b、6-7；D-004〈待實測〉）：只在 GitHub 的執行機上跑（雲端連不上台新的網站）。
// 從官方的下載頁找 SDK 的壓縮檔，下載、記下雜湊，在乾淨的資料夾裡看：
// - 裡面有沒有原生模組（.node、binding.gyp）、安裝時要不要跑腳本（install、postinstall、gypfile）；
// - 用 pnpm 裝進一個空的部署資料夾（pnpm 預設不跑相依套件的安裝腳本），不登入時 import 載不載得進來、有哪些匯出。
// 不登入、不提交、不快取：用完就丟。印出來的只有公開的檔名、版本、雜湊與是否成功。
// 用法：node tools/probes/taishin/sdk.mjs <工作資料夾>
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';

const PAGE = 'https://ml-fugle-api.tssco.com.tw/FugleSDK/docs/download/download-sdk/';
const work = resolve(process.argv[2] ?? 'taishin-probe');
const step = (name, value) => console.log(`${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

const page = await fetch(PAGE);
step('download page', page.status);
const html = await page.text();
const links = [...new Set([...html.matchAll(/href="([^"]+?\.(?:zip|tgz|tar\.gz|whl))"/gi)].map((m) => new URL(m[1], PAGE).href))];
step('archive links', links);
// Python 的是 .whl；npm 的套件檔是 .tgz（2026-12-01 下載頁上是 taishin-sdk-1.0.2.tgz）。
const picked = links.filter((l) => /\.tgz$/i.test(l) || (/node|javascript|(^|[^a-z])js([^a-z]|$)/i.test(basename(l)) && !/\.whl$/i.test(l)));
step('node archives', picked);
if (!picked.length) process.exit(0);

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
const extract = (file, into) => {
  mkdirSync(into, { recursive: true });
  const r = spawnSync(tar, ['-xf', file, '-C', into], { encoding: 'utf8' });
  return r.status === 0;
};

for (const [i, url] of picked.entries()) {
  const base = join(work, `sdk-${i}`);
  const dl = join(base, 'download');
  mkdirSync(dl, { recursive: true });
  const response = await fetch(url);
  const bytes = Buffer.from(await response.arrayBuffer());
  const file = join(dl, basename(new URL(url).pathname));
  writeFileSync(file, bytes);
  step(`[${i}] file`, { name: basename(file), status: response.status, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  const x = join(base, 'x');
  step(`[${i}] extracted`, extract(file, x));
  // 壓縮檔裡再包的 .tgz（npm 的套件檔）也打開看。
  for (const inner of walk(x).filter((f) => /\.(tgz|tar\.gz)$/i.test(f))) extract(inner, `${inner}.x`);
  const files = walk(x).map((f) => relative(x, f).replaceAll('\\', '/'));
  const isTarball = /\.tgz$/i.test(file);
  step(`[${i}] files`, files.length);
  step(`[${i}] native`, files.filter((f) => /\.node$|binding\.gyp$|\.(dll|so|dylib)$/i.test(f)));
  const packages = files.filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes('node_modules/'));
  const tarballs = files.filter((f) => /\.tgz$/i.test(f));
  step(`[${i}] tarballs`, tarballs);
  for (const p of packages) {
    try {
      const json = JSON.parse(readFileSync(join(x, p), 'utf8'));
      step(`[${i}] package ${p}`, {
        name: json.name, version: json.version, main: json.main, type: json.type, exports: json.exports ? Object.keys(typeof json.exports === 'string' ? { '.': 1 } : json.exports) : undefined,
        scripts: Object.keys(json.scripts ?? {}), gypfile: json.gypfile, engines: json.engines, os: json.os, cpu: json.cpu,
        dependencies: json.dependencies, optionalDependencies: json.optionalDependencies,
      });
    } catch { step(`[${i}] package ${p}`, 'unreadable'); }
  }

  // 裝進空的部署資料夾：有 .tgz 就裝它，沒有就裝最上層的套件資料夾。
  const target = isTarball ? file : tarballs[0] ? join(x, tarballs[0]) : packages[0] ? join(x, packages[0], '..') : undefined;
  if (!target) continue;
  const deploy = join(base, 'deploy');
  mkdirSync(deploy, { recursive: true });
  writeFileSync(join(deploy, 'package.json'), JSON.stringify({ name: 'taishin-probe', private: true, type: 'module' }));
  const add = spawnSync('pnpm', ['add', `file:${resolve(target)}`], { cwd: deploy, encoding: 'utf8', shell: process.platform === 'win32', timeout: 600_000 });
  step(`[${i}] pnpm add`, { status: add.status, ignoredBuilds: /ignored build scripts|approve-builds/i.test(`${add.stdout}${add.stderr}`) });
  if (add.status !== 0) console.log(`${add.stdout}\n${add.stderr}`.split(/\r?\n/).filter(Boolean).slice(-15).join('\n'));
  const deps = Object.keys(JSON.parse(readFileSync(join(deploy, 'package.json'), 'utf8')).dependencies ?? {});
  step(`[${i}] installed`, deps);
  for (const name of deps) {
    const code = `import(${JSON.stringify(name)}).then((m) => console.log(JSON.stringify(Object.keys(m).slice(0, 40))), (e) => { console.log('ERR ' + (e.code ?? e.name) + ' ' + String(e.message).slice(0, 300)); process.exitCode = 1; })`;
    const load = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: deploy, encoding: 'utf8', timeout: 60_000 });
    step(`[${i}] import ${name} without login`, { status: load.status, out: load.stdout.trim().slice(0, 600) });
  }
  const sizes = walk(deploy).reduce((n, f) => n + statSync(f).size, 0);
  step(`[${i}] deploy folder bytes`, sizes);
}
