// 挑要用哪一版（寫死在 compose 檔裡，不跟著更新）：選過就用選好的那一版；第一次安裝就下載最新的一版，交給它自己的管家裝完。
// 程式直接向 GitHub 下載、放在 istock 自己的地方，不經過 builder：builder 會執行網路上來的套件，不能讓它改得到這裡跑的程式。
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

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

function chosen() {
  try {
    const { current } = JSON.parse(readFileSync('/app/launch.json', 'utf8'));
    return COMMIT.test(current) && existsSync(`${VERSIONS}/${current}`) ? current : undefined;
  } catch { return undefined; }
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
