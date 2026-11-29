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
// 任何一步出錯都只寫一句、照樣結束在 0：這支失敗會擋住討論串開場。
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

if (process.env.CLAUDE_CODE_REMOTE !== 'true') process.exit(0);
const setupScript = process.argv.includes('--setup-script');
const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const notes = [];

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
  const { MISSING_WORDS_BLOCK, loadWords, wordsProblem, wordsWarning } = await import('../../tools/leak-scan.mjs');
  const loaded = loadWords({ root });
  // 還沒打開「缺清單就擋」時，缺清單只提醒，不說「不放行」。
  if (loaded.matcher) notes.push(`私人字詞清單：${loaded.source}，${loaded.matcher.size} 個字`);
  else notes.push(loaded.error || MISSING_WORDS_BLOCK ? wordsProblem(loaded) : wordsWarning());
} catch (e) {
  notes.push(`檢查私人字詞清單失敗：${e.message}`);
}

if (setupScript) {
  // setup script 的輸出只進雲端環境的紀錄：一行一件。session 開場時這支會以 hook 再跑一次，結果寫給 Claude。
  console.log(notes.join('\n'));
} else {
  console.log(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `雲端環境設定：${notes.join('；')}` },
  }));
}
