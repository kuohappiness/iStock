// builder 容器裡打包網頁 App（docs/tasks/linux-host.md 3.1、3.3）：在下載好的那一版的資料夾裡跑，由寫死的啟動程式（start/builder.mjs）叫起來。
// 照 tools/toolchain.json 下載鎖定版本的 pnpm（核對雜湊），照鎖檔裝套件、打包，把輸出收成一個 JSON 檔（路徑與 base64 的內容）。
// 收成一個檔：istock 那邊只開這一個檔來讀，不用走進 builder 隨時改得到的資料夾，也就不會被捷徑帶到別的地方。
// 用法：node installer/linux/build.mjs --commit <提交> --cache <資料夾> --out <檔>
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

/** 一個資料夾裡全部的檔，收成 { files: [{ path, data }] }；路徑用 /，照字母排。 */
export function pack(dir) {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((file) => ({ path: relative(dir, file).split(sep).join('/'), data: readFileSync(file).toString('base64') }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  if (!files.some((file) => file.path === 'index.html')) throw new Error('打包的輸出裡沒有 index.html');
  return JSON.stringify({ files });
}

/** 鎖定版本的 pnpm：下載、核對雜湊、解開；已經有這一版就沿用。回主程式所在的資料夾。 */
async function installPnpm(cache) {
  const { version, files } = JSON.parse(readFileSync(join(REPO, 'tools/toolchain.json'), 'utf8')).pnpm;
  const pin = files[`${process.platform}-${process.arch}`];
  if (!pin) throw new Error(`沒有 pnpm 在 ${process.platform}-${process.arch} 的檔`);
  const dir = join(cache, `pnpm-${version}-${pin.sha256.slice(0, 12)}`);
  if (existsSync(join(dir, '.verified'))) return join(dir, pin.bin);
  const answer = await fetch(pin.url, { signal: AbortSignal.timeout(600_000) });
  if (!answer.ok) throw new Error(`下載 pnpm 失敗：HTTP ${answer.status}`);
  const bytes = Buffer.from(await answer.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== pin.sha256) throw new Error('下載的 pnpm 和鎖定的雜湊不一樣');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const archive = join(cache, 'pnpm.tgz');
  writeFileSync(archive, bytes);
  execFileSync('tar', ['-xzf', archive, '-C', dir, `--strip-components=${pin.strip}`, '--no-same-owner']);
  rmSync(archive);
  writeFileSync(join(dir, '.verified'), '');
  return join(dir, pin.bin);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { commit: { type: 'string' }, cache: { type: 'string' }, out: { type: 'string' } } });
  if (!values.cache || !values.out) { console.error('用法：node installer/linux/build.mjs --commit <提交> --cache <資料夾> --out <檔>'); process.exit(2); }
  mkdirSync(values.cache, { recursive: true });
  const bin = await installPnpm(values.cache);
  // pnpm 查套件資料的暫存約 180 MB，跟著原始碼一起丟；套件本身在 store，留著下次用。
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, CI: 'true', ISTOCK_BUILD_COMMIT: values.commit ?? '', XDG_CACHE_HOME: join(REPO, '.cache') };
  const pnpm = (...args) => execFileSync(join(bin, 'pnpm'), args, { cwd: REPO, env, stdio: 'inherit' });
  // 網頁 App 打包時會收進每一個模組，它自己的 package.json 沒有列：模組的相依也要裝。
  pnpm('install', '--frozen-lockfile', '--filter', '@istock/web...', '--filter', '{./modules/*}...', '--store-dir', join(values.cache, 'store'), '--reporter', 'append-only');
  pnpm('--filter', '@istock/web', 'build');
  // 和 CI 一樣：打包的輸出裡不能有伺服器位址、本機路徑這類。
  execFileSync(process.execPath, ['tools/scan-build.mjs', 'apps/web/dist'], { cwd: REPO, stdio: 'inherit' });
  writeFileSync(values.out, pack(join(REPO, 'apps/web/dist')));
}
