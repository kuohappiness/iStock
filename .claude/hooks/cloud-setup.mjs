// Claude Code SessionStart hook，也是雲端環境的 setup script 呼叫的程式（加 --setup-script）。只在雲端（CLAUDE_CODE_REMOTE=true）執行，
// 在使用者的電腦上什麼都不做。雲端是新的 clone，沒有設 core.hooksPath，提交前的檢查不會跑；這支把它設好。
// setup script 只有幾行、存在雲端環境的設定裡，邏輯都放這裡（改它要經過 PR 與檢查）。setup script 的寫法（雲端 clone 的資料夾
// 可能叫 iStock 或 istock，兩種都找）：
//   for d in iStock istock; do
//     if [ -f "$d/.claude/hooks/cloud-setup.mjs" ]; then
//       (cd "$d" && CLAUDE_CODE_REMOTE=true CLAUDE_PROJECT_DIR="$PWD" node .claude/hooks/cloud-setup.mjs --setup-script) || echo "開場設定沒有做完"
//       break
//     fi
//   done
// 做的事：設 core.hooksPath、把 repo 的 Claude hook 接到這台機器、說私人字詞清單找不找得到、裝固定版本的 Node 26 與 pnpm
// 並 pnpm install --frozen-lockfile（雲端的映像只有 Node 22）。
// 任何一步出錯都只寫一句、照樣結束在 0：這支失敗會擋住討論串開場。每一步各寫一句結果，失敗的那步寫出是哪一步、為什麼。
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

if (process.env.CLAUDE_CODE_REMOTE !== 'true') process.exit(0);
const setupScript = process.argv.includes('--setup-script');
const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const notes = [];
// 整支的時間預算：session 開場的 hook 在 .claude/settings.json 設 180 秒，逾時會被整支砍掉、什麼都沒說，所以留 30 秒給前後；
// setup script 沒有這個時限。下載、解開、pnpm install 都用剩下的時間當時限，不夠就不做那一步並說出來。
// ISTOCK_SETUP_BUDGET_MS 只能縮短（測試用）。
const budget = Math.min(setupScript ? 900_000 : 150_000, Number(process.env.ISTOCK_SETUP_BUDGET_MS) || Infinity);
const deadline = Date.now() + budget;

try {
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
  notes.push('core.hooksPath 已設為 .githooks');
} catch (e) {
  notes.push(`設定 core.hooksPath 失敗：${String(e.stderr || e.message).trim().slice(-300)}`);
}

/**
 * 專案討論串的 session 以 repo 的上一層當專案資料夾，讀不到 repo 的 .claude/settings.json，裡面的 hook 都不會跑。
 * setup script 呼叫時與每次 session 開場時，把那份設定的 hook 抄進這台機器的使用者設定 ~/.claude/settings.json：
 * - 指令裡的 $CLAUDE_PROJECT_DIR 換成 repo 的絕對路徑，執行時 CLAUDE_PROJECT_DIR 也指回 repo（這支用它找 repo）；
 * - 專案資料夾就是這個 repo 時，repo 的設定讀得到，抄過去的那份直接結束，不跑兩次。只看路徑是不是同一個，
 *   不看資料夾裡有沒有某個檔：不然在專案資料夾放一個同名的檔，就能讓所有抄過去的 hook 都不跑；
 * - 先拿掉上次抄的（指令寫到這個 repo 的 hook）再照 repo 現在的設定重抄，重跑幾次結果都一樣；使用者設定裡其他的東西不動；
 * - repo 的設定裡一個 hook 都沒有時（例如切到還沒有 hook 的舊 commit），保留上次抄的，不清掉；
 * - 內容沒變就不寫；要寫時先寫暫存檔再改名，Claude Code 不會讀到寫到一半的設定。
 */
function installUserHooks() {
  if (/["'$`\\\s]/.test(root)) return `repo 的路徑有引號、空白或 $，沒有把 Claude 的 hook 接到使用者設定：${root}`;
  const own = JSON.parse(readFileSync(join(root, '.claude', 'settings.json'), 'utf8')).hooks ?? {};
  const file = join(homedir(), '.claude', 'settings.json');
  const user = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const mark = `${root}/.claude/hooks/`;
  const hooks = structuredClone(user.hooks ?? {});
  for (const event of Object.keys(hooks)) {
    hooks[event] = hooks[event].filter((group) => !group.hooks?.some((hook) => hook.command?.includes(mark)));
    if (!hooks[event].length) delete hooks[event];
  }
  let count = 0;
  const skip = `[ "$CLAUDE_PROJECT_DIR" = '${root}' ] || CLAUDE_PROJECT_DIR='${root}' `;
  for (const [event, groups] of Object.entries(own)) {
    hooks[event] = [...(hooks[event] ?? []), ...groups.map((group) => ({
      ...group,
      hooks: group.hooks.map((hook) => {
        if (typeof hook.command !== 'string') return hook;
        count++;
        return { ...hook, command: skip + hook.command.replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, root) };
      }),
    }))];
  }
  if (!count) return `repo 的設定裡沒有 Claude 的 hook，保留使用者設定裡上次抄的，沒有改 ${file}`;
  const next = { ...user, hooks };
  if (JSON.stringify(next) === JSON.stringify(user)) return `repo 的 ${count} 個 Claude hook 已接在 ${file}，內容沒變`;
  mkdirSync(dirname(file), { recursive: true });
  // 先寫暫存檔再改名，寫到一半不會留下壞掉的設定。設定是符號連結時改寫它連到的檔（連結留著），原本的權限（例如 0600）照舊。
  const target = existsSync(file) ? realpathSync(file) : file;
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
  if (existsSync(target)) chmodSync(temp, statSync(target).mode & 0o777);
  renameSync(temp, target);
  return `repo 的 ${count} 個 Claude hook 已接到 ${file}`;
}

// setup script 與每次 session 開場（含接續舊的 session）都重抄一次：repo 的 hook 改了（例如合併了新的檢查），
// 接續的 session 也換成新的設定，不會一直跑開場那時抄的舊版。
try {
  notes.push(installUserHooks());
} catch (e) {
  notes.push(`把 Claude 的 hook 接到使用者設定失敗：${e.message}`);
}

// 私人字詞清單（D-002 第 6 點）：開場就說找不找得到，不要等到 commit 被擋才知道。只寫個數，不寫內容。
try {
  const { loadWords, wordsProblem } = await import('../../tools/leak-scan.mjs');
  const loaded = loadWords({ root });
  notes.push(loaded.matcher ? `私人字詞清單：${loaded.source}，${loaded.matcher.size} 個字` : wordsProblem(loaded));
} catch (e) {
  notes.push(`檢查私人字詞清單失敗：${e.message}`);
}

// Node 26 與 pnpm（D-004 第 8 點）：照 tools/toolchain.json 下載、用 repo 裡寫死的 SHA-256 核對再裝（tools/toolchain.mjs）。
// session 開場時把兩個 bin 資料夾寫進 CLAUDE_ENV_FILE，之後的 Bash 指令都用這兩個（git hook 也跟著用）；setup script 沒有這個檔，只裝。
// 接著 pnpm install --frozen-lockfile：鎖檔和裝好的對得上就跳過（新的 session 可能從前一個的快照開機）。
await (async () => {
  let toolchain;
  try {
    toolchain = await import('../../tools/toolchain.mjs');
  } catch (e) {
    notes.push(`Node 26 與 pnpm 沒有裝：讀不到 tools/toolchain.mjs（${e.message}）`);
    return;
  }
  const bins = {};
  for (const name of ['node', 'pnpm']) {
    try {
      const result = toolchain.install(name, { deadline });
      bins[name] = result.bin;
      notes.push(result.note);
    } catch (e) {
      notes.push(`裝 ${name} 這步失敗：${e.message}`);
    }
  }
  if (!bins.node || !bins.pnpm) {
    notes.push('pnpm install 沒有跑：Node 26 或 pnpm 沒裝好');
    return;
  }
  const path = `${bins.node}:${bins.pnpm}`;
  if (process.env.CLAUDE_ENV_FILE) {
    if (/["'$`\\\s]/.test(path)) {
      notes.push(`Node 26 與 pnpm 的路徑有引號、空白或 $，沒有寫進 CLAUDE_ENV_FILE：之後的指令還是用映像裡的 Node`);
    } else {
      try {
        const line = `export PATH='${path}':"$PATH"`;
        const current = existsSync(process.env.CLAUDE_ENV_FILE) ? readFileSync(process.env.CLAUDE_ENV_FILE, 'utf8') : '';
        if (!current.split('\n').includes(line)) appendFileSync(process.env.CLAUDE_ENV_FILE, `${line}\n`);
        notes.push('之後的指令用 Node 26 與 pnpm（寫進 CLAUDE_ENV_FILE）');
      } catch (e) {
        notes.push(`把 Node 26 與 pnpm 寫進 CLAUDE_ENV_FILE 失敗：${e.message}`);
      }
    }
  }
  const state = toolchain.installState({ root });
  if (state === 'no-lockfile') return notes.push('pnpm install 沒有跑：repo 裡沒有 pnpm-lock.yaml');
  if (state === 'no-packages') return notes.push('pnpm install 不用跑：鎖檔裡沒有套件');
  if (state === 'current') return notes.push('pnpm install 不用跑：裝好的套件和鎖檔一樣');
  const left = deadline - Date.now();
  if (left < 5_000) return notes.push('pnpm install --frozen-lockfile 沒有跑：時間不夠，請手動跑一次');
  try {
    execFileSync(`${bins.pnpm}/pnpm`, ['install', '--frozen-lockfile'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: left, env: { ...process.env, PATH: `${path}:${process.env.PATH ?? ''}` },
    });
    notes.push('pnpm install --frozen-lockfile 裝好了');
  } catch (e) {
    if (e.code === 'ETIMEDOUT') return notes.push('pnpm install --frozen-lockfile 這步逾時，請手動跑一次');
    const output = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim().split('\n').filter((line) => /ERR_PNPM|Error|error/.test(line)).slice(-3).join(' ');
    notes.push(`pnpm install --frozen-lockfile 這步失敗：${output || `exit ${e.status}`}`);
  }
})();

/** Claude Code 從 stdin 給的 SessionStart 資料裡的 source（startup、resume…）；讀不到時當作 startup。 */
function sessionSource() {
  if (process.stdin.isTTY) return 'startup';
  try { return JSON.parse(readFileSync(0, 'utf8') || '{}').source ?? 'startup'; } catch { return 'startup'; }
}

// 開場摘要（D-015 第 4 點、docs/workflow.md〈開工前先看〉）：新的 session 開場跑一次 tools/in-flight.mjs，結果接在設定結果後面，
// AI 不必自己再跑一次。接續舊的 session 不跑（對話裡已經有一份，省 token），setup script 不跑（沒有對話）。
// repo 裡沒有這支（例如切到舊的 commit）就不跑；逾時、失敗只寫一句（逾時前印出的照附），不擋開場。輸出最多 8000 字。
let brief = '';
if (!setupScript && sessionSource() === 'startup' && existsSync(join(root, 'tools', 'in-flight.mjs'))) {
  const left = Math.min(60_000, deadline - Date.now() - 2_000);
  if (left < 5_000) {
    notes.push('開場摘要沒有跑：時間不夠，請手動跑 node tools/in-flight.mjs');
  } else {
    const result = spawnSync(process.execPath, [join(root, 'tools', 'in-flight.mjs')], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: left, maxBuffer: 1024 * 1024,
    });
    let text = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    if (text.length > 8_000) text = `${text.slice(0, 8_000)}\n…（太長，截斷；完整的請手動跑 node tools/in-flight.mjs）`;
    // 逾時：已經印出來的照樣附上（最慢的通常是最後幾步），說沒跑完。
    const timedOut = result.error?.code === 'ETIMEDOUT' || Boolean(result.signal);
    if (timedOut) notes.push('開場摘要逾時，沒跑完，請手動跑 node tools/in-flight.mjs');
    else if (!text) notes.push(`開場摘要沒有輸出（exit ${result.status}），請手動跑 node tools/in-flight.mjs`);
    if (text) brief = timedOut ? `${text}\n（沒跑完：逾時）` : text;
  }
}

if (setupScript) {
  // setup script 的輸出只進雲端環境的紀錄：一行一件。session 開場時這支會以 hook 再跑一次，結果寫給 Claude。
  console.log(notes.join('\n'));
} else {
  console.log(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `雲端環境設定：${notes.join('；')}${brief ? `\n\n${brief}` : ''}` },
  }));
}
