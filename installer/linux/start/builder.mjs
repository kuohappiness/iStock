// 照 istock 的要求打包網頁 App（寫死在 compose 檔裡，不跟著更新）：下載那一版、執行它自己的打包程式、把結果放好。
// 這裡會執行網路上來的套件，所以這個容器碰不到資料、金鑰、Tailscale；istock 只收網頁的檔，不拿這裡的程式去跑。
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const { ISTOCK_TAR: tar } = process.env;
const LIMIT_MS = 60 * 60_000;
const say = (text) => console.log(`[打包] ${text}`);
const asked = readFileSync('/ask/build.json');
/** 只留結果：打包時執行過網路上來的套件，別的都不留給下一次（快取也是，每次重新下載、核對）。 */
const clean = () => {
  for (const entry of readdirSync('/build', { withFileTypes: true })) {
    if (entry.isFile() && /^(?:done|result|web-[0-9a-f]{40})\.json$/.test(entry.name)) continue;
    // 權限被改掉的資料夾要先改回來才刪得掉。
    if (entry.isDirectory()) execFileSync('chmod', ['-R', 'u+rwX', `/build/${entry.name}`]);
    rmSync(`/build/${entry.name}`, { recursive: true, force: true });
  }
};
/** 把做完的要求記下來，外面那支 shell 才不會重做同一個。 */
const done = (result) => {
  // 先真的寫進硬碟再說好了：剛好停電也不會有結果卻少了檔。
  execFileSync('sync', ['-f', '/build']);
  writeFileSync('/build/result.tmp', JSON.stringify(result));
  renameSync('/build/result.tmp', '/build/result.json');
  writeFileSync('/build/done.tmp', asked);
  renameSync('/build/done.tmp', '/build/done.json');
};

let child;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 沒有在跑 */ } process.exit(143); });

let request = {};
try { request = JSON.parse(asked.toString('utf8')); } catch { /* 下面會擋 */ }
const { id, commit } = request;
if (!/^[0-9a-f-]{36}$/.test(id) || !/^[0-9a-f]{40}$/.test(commit)) {
  say('看不懂要求，略過');
  done({ ok: false, step: 'request' });
  process.exit(0);
}

const started = Date.now();
const work = '/build/work';
let step = 'download';
try {
  say(`開始打包 ${commit.slice(0, 7)}`);
  clean();
  mkdirSync(work, { recursive: true });
  const answer = await fetch(`${tar}/${commit}`, { headers: { 'User-Agent': 'istock-host' }, signal: AbortSignal.timeout(300_000) });
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  writeFileSync('/build/source.tgz', Buffer.from(await answer.arrayBuffer()));
  execFileSync('tar', ['-xzf', '/build/source.tgz', '-C', work, '--strip-components=1', '--no-same-owner'], { stdio: ['ignore', 'ignore', 'pipe'] });
  rmSync('/build/source.tgz');
  step = 'build';
  child = spawn(process.execPath, ['installer/linux/build.mjs', '--commit', commit, '--cache', '/build/cache', '--out', '/build/web.tmp'], { cwd: work, stdio: ['ignore', 'inherit', 'inherit'], detached: true });
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 剛好結束 */ } }, LIMIT_MS);
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (exit, signal) => resolve(exit ?? signal)); });
  clearTimeout(timer);
  if (code !== 0) throw new Error(`結束代碼 ${code}`);
  for (const name of readdirSync('/build')) if (/^web-[0-9a-f]{40}\.json$/.test(name)) rmSync(`/build/${name}`);
  renameSync('/build/web.tmp', `/build/web-${commit}.json`);
  done({ id, commit, ok: true });
  say(`打包好了，花 ${Math.round((Date.now() - started) / 1000)} 秒`);
} catch (error) {
  say(`打包失敗（${step}：${error.cause?.code ?? error.code ?? error.message}）`);
  done({ id, commit, ok: false, step });
} finally {
  clean();
}
