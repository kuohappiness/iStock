// 產生 installer/linux/compose.yml（docs/tasks/linux-host.md 第 2 段）：使用者只上傳這一個檔，所以寫死的啟動程式要放在裡面；
// 程式分開寫在 installer/linux/start/，才看得懂、測得到。版本與映像的雜湊也在這裡鎖定。
// 用法：
//   node tools/linux-compose.mjs --write   重新產生
//   node tools/linux-compose.mjs --check   和現在的檔比對，不一樣就 exit 1（tests/linux-compose.test.mjs 也查）
// 換映像：標籤與雜湊一起換（docker pull 之後看 docker images --digests，再和 Docker Hub 網頁上的那個對一次）；Node 的版本要和 tools/toolchain.json 一樣。
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FOLDER = new URL('../installer/linux/', import.meta.url);
export const OUTPUT = fileURLToPath(new URL('compose.yml', FOLDER));
export const IMAGES = {
  NODE_IMAGE: 'node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9',
  TAILSCALE_IMAGE: 'tailscale/tailscale:v1.106.6@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45',
};

const read = (name) => readFileSync(new URL(name, FOLDER), 'utf8').replaceAll('\r\n', '\n');

/** 組出 compose.yml：@@名稱@@ 換成映像，單獨一行的 @@start/檔@@ 換成那支程式（縮排比上一行的「- |」多兩格；$ 寫兩次，compose 才不會當成變數）。 */
export function render(template = read('compose.template.yml')) {
  const lines = template.split('\n');
  return lines.map((line, i) => {
    const file = /^@@(start\/[a-z0-9.-]+)@@$/.exec(line)?.[1];
    if (!file) return line.replace(/@@([A-Z_]+)@@/g, (_, name) => IMAGES[name] ?? (() => { throw new Error(`不認得 ${name}`); })());
    const indent = `${/^ */.exec(lines[i - 1])[0]}  `;
    return read(file).trimEnd().replaceAll('$', '$$$$').split('\n').map((text) => (text ? indent + text : '')).join('\n');
  }).join('\n');
}

const direct = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (direct) {
  const mode = process.argv[2];
  if (mode === '--write') {
    writeFileSync(OUTPUT, render());
  } else if (mode === '--check') {
    let now = '';
    try { now = readFileSync(OUTPUT, 'utf8').replaceAll('\r\n', '\n'); } catch { /* 還沒產生 */ }
    if (now !== render()) { console.error('installer/linux/compose.yml 和來源不一樣：跑 node tools/linux-compose.mjs --write'); process.exitCode = 1; }
  } else {
    console.error('用法：node tools/linux-compose.mjs --write|--check');
    process.exitCode = 2;
  }
}
