// 挑要用哪一版（寫死在 compose 檔裡，不跟著更新）：選過就用選好的那一版；第一次安裝就下載最新的一版，交給它自己的管家裝完。
// 程式直接向 GitHub 下載、放在 istock 自己的地方，不經過 builder：builder 會執行網路上來的套件，不能讓它改得到這裡跑的程式。
import { execFileSync } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const { ISTOCK_API: api, ISTOCK_TAR: tar, ISTOCK_REF: ref } = process.env;
const VERSIONS = '/app/versions';
const COMMIT = /^[0-9a-f]{40}$/;
const say = (text) => console.log(`[啟動] ${text}`);
const nap = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(143));

/** 準備容器可能還沒做完（主機重開時也不保證順序）：等到每個儲存區都寫得進去。 */
async function folders() {
  for (let i = 0; ; i++) {
    try {
      for (const dir of ['/app', '/data', '/keys', '/ask', '/run/istock']) accessSync(dir, constants.W_OK);
      return;
    } catch { if (i % 30 === 0) say('等儲存區準備好'); }
    await nap(1);
  }
}

const have = (version) => COMMIT.test(version) && existsSync(`${VERSIONS}/${version}`);
function save(launch) {
  const write = () => {
    const fd = openSync('/app/launch.new', 'w', 0o600);
    try { writeFileSync(fd, JSON.stringify(launch)); fsyncSync(fd); } finally { closeSync(fd); }
  };
  // 空間滿了：先刪掉可以重做的，不然新版、上一版都開不了。
  try { write(); } catch { rmSync('/app/cache', { recursive: true, force: true }); write(); }
  renameSync('/app/launch.new', '/app/launch.json');
}

/**
 * 記著的那一版。剛換的新版（trial 是開過幾次）開過兩次都沒有說開好了，就換回上一版；資料要不要還原由上一版的管家看（rolledBack）。
 * 新版的管家自己壞掉、停住也一樣：它說開好了才會把 trial 拿掉，停住的由 pid1.sh 結束。
 * 伺服器關著時沒有在試（只有 unproven），這時管家自己壞掉三次也換（pid1.sh 記在 /app/crashes）。
 */
function chosen() {
  let launch;
  try { launch = JSON.parse(readFileSync('/app/launch.json', 'utf8')); } catch { return undefined; }
  const { current, previous, trial, backup, boot, unproven } = launch ?? {};
  let crashes = 0;
  if (unproven) { try { crashes = readFileSync('/app/crashes', 'utf8').split('\n').filter((line) => line === current).length; } catch { /* 沒有壞過 */ } }
  else rmSync('/app/crashes', { force: true });
  if (!Number.isInteger(trial) && crashes < 3) return have(current) ? current : undefined;
  if ((trial >= 2 || crashes >= 3 || !have(current)) && have(previous)) {
    say(`新版 ${String(current).slice(0, 7)} 沒有開好，換回上一版 ${previous.slice(0, 7)}`);
    rmSync('/app/crashes', { force: true });
    save({ current: previous, boot, rolledBack: { from: current, backup } });
    return previous;
  }
  if (!have(current)) return undefined;
  if (Number.isInteger(trial)) save({ ...launch, trial: trial + 1 });
  return current;
}

async function get(url, accept) {
  const answer = await fetch(url, { headers: { Accept: accept, 'User-Agent': 'istock-host' }, signal: AbortSignal.timeout(300_000) });
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  return Buffer.from(await answer.arrayBuffer());
}

async function firstInstall() {
  const commit = COMMIT.test(ref) ? ref : (await get(`${api}/commits/${ref}`, 'application/vnd.github.sha')).toString('utf8').trim();
  if (!COMMIT.test(commit)) throw new Error('查不到最新的版本');
  // 上次沒裝成的不留；裝好的（有記號）不動，就算記著要用哪一版的檔讀不出來。
  mkdirSync(VERSIONS, { recursive: true });
  for (const name of readdirSync(VERSIONS)) if (name !== commit && !existsSync(`${VERSIONS}/${name}/.istock-ready`)) rmSync(`${VERSIONS}/${name}`, { recursive: true, force: true });
  // 上次下載完整的（改好名字的）直接用。
  if (!existsSync(`${VERSIONS}/${commit}`)) {
    say(`第一次安裝：下載 iStock（${commit.slice(0, 7)}）`);
    const temporary = `${VERSIONS}/.new`;
    mkdirSync(temporary, { recursive: true });
    writeFileSync('/app/source.tgz', await get(`${tar}/${commit}`, '*/*'));
    execFileSync('tar', ['-xzf', '/app/source.tgz', '-C', temporary, '--strip-components=1', '--no-same-owner'], { stdio: ['ignore', 'ignore', 'pipe'] });
    rmSync('/app/source.tgz');
    // 改名之後就當成完整的：先真的寫進硬碟，剛好停電也不會留下空的檔。
    execFileSync('sync', ['-f', temporary]);
    renameSync(temporary, `${VERSIONS}/${commit}`);
  }
  return commit;
}

await folders();
let version = chosen();
for (let wait = 10; !version; wait = Math.min(wait * 2, 300)) {
  try { version = await firstInstall(); } catch (error) {
    say(`還裝不了（${error.cause?.code ?? error.code ?? error.message}），${wait} 秒後再試`);
    await nap(wait);
  }
}
writeFileSync('/tmp/istock-version', version);
