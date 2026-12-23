// git、gh、curl、wget 的外層腳本（家目錄 .istock-guard/bin/ 的每一支都叫這裡）：先在另一個程序檢查，過了才叫真的那一支。
// 檢查當掉、15 秒沒跑完、規則載入失敗、結果讀不懂，一律擋（docs/agents/hooks-and-tools.md〈Gemini 雲端的外層腳本〉）。
// 用法（由安裝的腳本叫，不要自己跑）：node run.mjs git|gh|curl|wget 參數…
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HTTP_TOOLS, INSTALL, MARK, TOOLS, binDir, findOnPath, readManifest } from './paths.mjs';

/** 15 秒；環境變數只能改短（測試用），改短只會多擋。 */
const LIMIT_MS = Math.min(15_000, Number(process.env.ISTOCK_GUARD_LIMIT_MS) || 15_000);
const BLOCKED = 2;
/** 外層腳本裡又叫到外層腳本的層數（git 叫 hook、hook 再叫 git 是正常的）。太深就是互相叫個不停，停下來。 */
const DEPTH = 'ISTOCK_GUARD_DEPTH';
const MAX_DEPTH = 10;
// 這個檔在 <家目錄>/.istock-guard/app/tools/cloud-guard/：從自己的位置往上找，不看 HOME，換掉 HOME 也讀得到設定。
const home = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const [tool, ...argv] = process.argv.slice(2);

function block(problems) {
  const lines = problems.map((problem) => `[istock-guard] 已擋下 ${tool}：${problem}。`);
  process.stderr.write(`${lines.join('\n')}\n[istock-guard] 照上面說的改了再做，不要換寫法繞過；做不到就停下來告訴使用者。\n`);
  process.exitCode = BLOCKED;
}

/** gh 會從標準輸入讀要送出的文字（--body-file -、--input -、-F 欄位=@-）：先讀完，檢查和送出的才是同一份。 */
const readsInput = () => tool === 'gh' && argv.some((word) => /^(-|--(body-file|input)=-|(--field=|-[A-Za-z]+=?)?[^\s=]+=@-|-[A-Za-z]+=?-)$/.test(word) || /\/dev\/(stdin|fd\/0)$|\/proc\/[^/]+\/fd\/0$/.test(word));

function main() {
  if (![...TOOLS, ...HTTP_TOOLS].includes(tool)) return block(['不認得的程式']);
  const depth = Number(process.env[DEPTH]) || 0;
  if (depth >= MAX_DEPTH) return block([`外層腳本和別的程式互相叫個不停（${MAX_DEPTH} 層），停下來。告訴使用者，請 Claude 修`]);
  const manifest = readManifest(home);
  const real = [manifest?.real?.[tool], findOnPath(tool, { skip: binDir(home) })].find((path) => path && existsSync(path));
  if (!manifest?.id || !real) return block([`外層腳本的設定讀不了，或找不到真的 ${tool}`]);
  let stdin;
  if (readsInput()) {
    if (process.stdin.isTTY) return block(['要從標準輸入讀文字，卻沒有接輸入']);
    stdin = readFileSync(0);
  }
  // 檢查自己叫的 git 是真的那一支，不再繞回外層腳本。
  const path = (process.env.PATH ?? '').split(delimiter).filter((dir) => dir && resolve(dir) !== binDir(home)).join(delimiter);
  const nonce = randomUUID();
  const checked = spawnSync(process.execPath, [join(home, 'app', 'tools', 'cloud-guard', 'worker.mjs')], {
    input: JSON.stringify({ nonce, tool, argv, home, stdin: stdin?.toString('base64') }),
    env: { ...process.env, PATH: `${dirname(manifest.real.git)}${delimiter}${path}` },
    encoding: 'utf8', timeout: LIMIT_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 24,
  });
  if (checked.error?.code === 'ETIMEDOUT') return block([`檢查 ${LIMIT_MS / 1000} 秒沒跑完，不放行。再做一次；還是一樣就停下來告訴使用者`]);
  let result;
  try { result = JSON.parse(checked.stdout); } catch { /* 下面擋下 */ }
  if (checked.error || checked.status !== 0 || result?.nonce !== nonce || !Array.isArray(result.problems)) {
    // 出錯的原文可能帶著參數，只留錯誤的種類。
    const kind = /^(\w*Error)\b/m.exec(checked.stderr ?? '')?.[1] ?? (checked.signal || `exit ${checked.status}`);
    return block([`檢查本身出錯（${kind}），不放行。跑 ${INSTALL} 重裝，再做一次`]);
  }
  if (result.problems.length) return block(result.problems);

  // 作者名稱只用 repo 設定裡的（安裝時設成 Gemini），環境變數會蓋過它。
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)$/.test(name)));
  env[DEPTH] = String(depth + 1);
  if (tool === 'git') env[MARK] = manifest.id;
  else {
    // 真的 gh 可能也是一層包裝，會再從 PATH 找 gh（Gemini 的雲端就是）：PATH 還留著外層腳本的話會一直互相叫、停不下來。
    // 記號也不給：gh 自己叫的 git 沒經過檢查，要 commit、push 時讓 git hook 擋下。
    env.PATH = path;
    delete env[MARK];
    // 不讓 gh 開問答或編輯器：那時才打的字檢查看不到，沒寫的內容要讓 gh 自己報錯。
    env.GH_PROMPT_DISABLED = '1';
  }
  const done = spawnSync(real, argv, { env, input: stdin, stdio: [stdin ? 'pipe' : 'inherit', 'inherit', 'inherit'] });
  if (done.status === null && !done.signal) return block([`真的 ${tool} 開不起來`]);
  process.exitCode = done.status ?? 128 + (constants.signals[done.signal] ?? 0);
  return undefined;
}

try { main(); } catch (error) { block([`檢查本身出錯（${error?.name ?? '不明'}），不放行`]); }
