// Bash 與 PowerShell 指令的規則（進入點是 block-dangerous-git.mjs，.claude/settings.json 的 matcher）：擋下會誤 commit 別人的修改、毀掉工作、
// 跳過或關掉提交前的檢查，或不經過 git 直接寫到 GitHub 的指令（AGENTS.md「底線」、docs/decisions/D-002.md）。
// 同一個資料夾可能有好幾個 AI session 同時工作，這些指令做了改不回來；repo 是公開的，推上去就公開。
// - 先用 shell-words.mjs 把指令拆開，只看真正會執行的 git、gh 等指令與參數：引號裡的 commit 訊息、heredoc 的內容不算
//   （例外：私人字詞清單的算式規則看整段文字，引號與 heredoc 裡的也算，見 word-list-rules.mjs 的 scriptProblems）。
//   bash -c、sh -c、eval、cmd /c、pwsh -Command、$(…)、sudo 與 watch 這類轉手執行的指令一樣拆開來看；node -e、python -c 的程式碼整串比對。
//   用變數、別名、檔案拼出來的指令看不到，記在 docs/backlog.md〈已知的限制〉。
// - git 的長參數可以縮寫（--no-verif 等於 --no-verify），這裡用前綴比對；短參數可以併在一起（-nm 訊息）。
// - commit、merge、pull、push 之前，這段指令走過的每個資料夾都確認 core.hooksPath 是 .githooks、hook 能執行，不然提交前的檢查不會跑。
// - gh 送上 GitHub 的文字（PR、issue、留言、說明）不經過 git hook、一送出就公開：過 tools/leak-scan.mjs 的偵測器，看不到內容的擋下。
// - 私人字詞清單只由使用者建（D-002 第 6 點）：指令裡設、換掉、拿掉或印出 LEAK_SCAN_WORDS、CLAUDE_CODE_REMOTE，或碰清單的檔，一律擋下
//   （規則在 word-list-rules.mjs）。
// - 讀不懂輸入、拆不開的指令或檢查本身出錯時，一律擋下（安全用的 hook 不能靜靜放行）；拆不開的請 Claude 把指令改成拆得開的寫法。
// 命中時 hook-entry.mjs 以 exit code 2 結束，stderr 的訊息會回給 Claude。只用 Node 內建的模組。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { describe, loadWords, repoTop, scanText, wordsProblem } from '../../tools/leak-scan.mjs';
import { parse, UNKNOWN } from './shell-words.mjs';
import {
  WORD_BRACES, WORD_ENV_GONE, WORD_ENV_SHOWN, WORD_GLOB_CWD, WORD_HINTS, WORD_INDIRECT, WORD_LIST, assignProblem, builtinProblem, codeProblems, isEnvironFile,
  isWordsVar, scriptProblems, touchesWordList, usesInArithmetic, usesIndirect, usesSecretValue,
} from './word-list-rules.mjs';

const SHARED = '。同一個資料夾可能有其他 AI session 正在工作';
const HOOKS = '：提交前的檢查沒通過就修到通過，跳過或關掉它，等於讓金鑰、個人資訊直接進公開的 repo';
const DIRECT = '：檔案只經過 git 提交，提交前的檢查才擋得到（repo 是公開的，寫上 GitHub 就公開）';

/** 指令名稱：去掉路徑、副檔名，轉小寫（PowerShell 的 Git、GIT.EXE 一樣會執行 git）。 */
const programName = (word) => word.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');
/** --no-verify 與 git 接受的縮寫（--no-v 到 --no-verify；太短的縮寫 git 會說有歧義，擋了也無妨）。 */
const isNoVerify = (word) => { const key = word.split('=')[0]; return key.length >= 6 && '--no-verify'.startsWith(key); };
/** 不跑 hook、只讀的內建指令：參數裡的 --no-verify 只會是要找或要顯示的字。 */
const NO_VERIFY_IS_TEXT = new Set(['log', 'grep', 'show', 'diff', 'tag', 'blame', 'shortlog', 'reflog', 'whatchanged', 'rev-list', 'describe', 'status', 'help',
  'ls-files', 'ls-tree', 'cat-file', 'notes', 'range-diff', 'annotate']);
/** 代表「整個資料夾」的 pathspec。 */
const WHOLE_TREE = new Set(['.', './', ':/', ':', '*', ':(top)', ':/*', '.\\']);
/** 請 Claude 自己修好再做一次的原因（repo 的設定、指令的寫法），不是請使用者動手；hookMessage 用它分開說明。 */
const SELF_FIX = new Set();
const selfFix = (reason) => { SELF_FIX.add(reason); return reason; };
/** 已知會誤擋的規則（docs/backlog.md〈已知的限制〉）：擋下的訊息附上 Claude 自己改寫就能過的方法；hookMessage 把它附在最後。 */
const HINTS = new Map();
const withHint = (reason, hint) => { HINTS.set(reason, hint); return reason; };
// 私人字詞清單（word-list-rules.mjs）：誤擋時的改寫方法；看不出資料夾的萬用字元與太多種的大括號請 Claude 自己改寫法。
for (const [reason, hint] of WORD_HINTS) withHint(reason, hint);
selfFix(WORD_GLOB_CWD);
selfFix(WORD_BRACES);
selfFix(WORD_INDIRECT);
const CODE_TEXT ='（在直譯器的程式碼裡比對到）';
const CODE_TEXT_HINT = '標著「在直譯器的程式碼裡比對到」的，是整串比對程式碼文字找到的：那段 git 指令如果只是字串、測試名稱或給腳本的參數，不會被執行，就改寫那段文字（例如只比對名稱裡的一部分），不用請使用者動手；真的要執行它，才照上面請使用者執行。';
/** 拆不開的指令：看不懂就不放行。 */
const UNPARSED = selfFix('這段指令拆不開（引號、括號、反引號或 heredoc 沒有配對，或變數設定的陣列索引有空白，例如 arr[i + 1]=x），安全檢查看不懂就不放行。把引號與括號補齊、索引拿掉空白或加引號（arr[i+1]=x、arr["$k"]=x），或拆成幾個簡單的指令再跑一次');
const GIT_CONFIG_FILE = /(^|[\\/])\.git[\\/]+config(\.worktree)?$/i;

/** 參數規格：值放在下一個字的短參數、值只能接在後面的短參數、要值的長參數、值只能用 = 給的長參數、其他長參數（縮寫比對用）。 */
const SPECS = {
  commit: {
    shortValue: 'mFCct', shortOptional: 'Su',
    longValue: ['message', 'file', 'reuse-message', 'reedit-message', 'fixup', 'squash', 'author', 'date', 'template', 'cleanup', 'trailer', 'pathspec-from-file'],
    longOptional: ['gpg-sign', 'untracked-files'],
    long: ['quiet', 'verbose', 'reset-author', 'signoff', 'edit', 'status', 'all', 'include', 'interactive', 'patch', 'only', 'verify', 'no-verify',
      'dry-run', 'short', 'branch', 'ahead-behind', 'porcelain', 'long', 'null', 'amend', 'no-post-rewrite', 'allow-empty', 'allow-empty-message', 'pathspec-file-nul'],
  },
  push: {
    shortValue: 'o', shortOptional: '',
    longValue: ['repo', 'receive-pack', 'exec', 'push-option'],
    longOptional: ['force-with-lease', 'recurse-submodules', 'signed'],
    long: ['all', 'branches', 'mirror', 'delete', 'tags', 'follow-tags', 'dry-run', 'porcelain', 'force', 'force-if-includes', 'atomic', 'prune',
      'verbose', 'quiet', 'progress', 'set-upstream', 'thin', 'verify', 'no-verify', 'ipv4', 'ipv6'],
  },
  pull: {
    shortValue: 'sXoj', shortOptional: 'rS',
    longValue: ['strategy', 'strategy-option', 'depth', 'deepen', 'shallow-since', 'shallow-exclude', 'upload-pack', 'negotiation-tip', 'server-option', 'jobs', 'refmap', 'cleanup'],
    longOptional: ['rebase', 'gpg-sign', 'log', 'recurse-submodules'],
    long: ['verify', 'no-verify', 'verify-signatures', 'no-verify-signatures', 'force', 'all', 'append', 'unshallow', 'update-shallow', 'tags', 'prune', 'keep', 'progress',
      'quiet', 'verbose', 'ff', 'ff-only', 'commit', 'edit', 'squash', 'stat', 'signoff', 'autostash', 'allow-unrelated-histories', 'set-upstream', 'dry-run', 'ipv4', 'ipv6'],
  },
  add: {
    shortValue: '', shortOptional: '',
    longValue: ['chmod', 'pathspec-from-file'], longOptional: [],
    long: ['dry-run', 'verbose', 'interactive', 'patch', 'edit', 'force', 'update', 'renormalize', 'intent-to-add', 'all', 'ignore-removal',
      'no-ignore-removal', 'refresh', 'ignore-errors', 'ignore-missing', 'sparse', 'pathspec-file-nul'],
  },
  reset: {
    shortValue: '', shortOptional: '', longValue: ['pathspec-from-file'], longOptional: [],
    long: ['hard', 'soft', 'mixed', 'merge', 'keep', 'quiet', 'patch', 'intent-to-add', 'refresh', 'recurse-submodules', 'pathspec-file-nul'],
  },
  clean: { shortValue: 'e', shortOptional: '', longValue: ['exclude'], longOptional: [], long: ['force', 'dry-run', 'quiet', 'interactive'] },
  checkout: {
    shortValue: 'bB', shortOptional: '', longValue: ['orphan', 'pathspec-from-file'], longOptional: ['track', 'conflict', 'recurse-submodules'],
    long: ['quiet', 'progress', 'force', 'ours', 'theirs', 'merge', 'detach', 'ignore-skip-worktree-bits', 'ignore-other-worktrees', 'patch',
      'overlay', 'guess', 'pathspec-file-nul'],
  },
  restore: {
    shortValue: 's', shortOptional: '', longValue: ['source', 'pathspec-from-file'], longOptional: ['conflict', 'recurse-submodules'],
    long: ['staged', 'worktree', 'patch', 'quiet', 'progress', 'ours', 'theirs', 'merge', 'ignore-unmerged', 'overlay', 'ignore-skip-worktree-bits', 'pathspec-file-nul'],
  },
  switch: {
    shortValue: 'cC', shortOptional: '', longValue: ['create', 'force-create', 'orphan'], longOptional: ['track', 'conflict', 'recurse-submodules'],
    long: ['detach', 'guess', 'force', 'discard-changes', 'merge', 'quiet', 'progress', 'ignore-other-worktrees'],
  },
};

/** git 參數依規格拆開：flags 是 { raw, short? , long?: 長參數的全名或候選清單 }，值不會被當成參數。 */
function parseArgs(args, spec = { shortValue: '', shortOptional: '', longValue: [], longOptional: [], long: [] }) {
  const flags = [];
  const positionals = [];
  const allLong = [...spec.longValue, ...spec.longOptional, ...spec.long];
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (word.startsWith('--') && word.length > 2) {
      const [key, ...rest] = word.slice(2).split('=');
      const exact = allLong.includes(key) ? [key] : allLong.filter((name) => name.startsWith(key));
      const names = exact.length ? exact : [key];
      flags.push({ raw: word, long: names });
      if (names.length === 1 && spec.longValue.includes(names[0]) && !rest.length) i++;
      continue;
    }
    if (word.startsWith('-') && word.length > 1 && !/^-\d+$/.test(word)) {
      for (let j = 1; j < word.length; j++) {
        const letter = word[j];
        flags.push({ raw: word, short: letter });
        if (spec.shortValue.includes(letter)) { if (j === word.length - 1) i++; break; }
        if (spec.shortOptional.includes(letter)) break;
      }
      continue;
    }
    positionals.push(word);
  }
  const has = (short, ...longs) => flags.some((flag) => (short && flag.short === short) || (flag.long && flag.long.some((name) => longs.includes(name))));
  return { flags, positionals, has };
}

/** git config 的鍵與值有沒有關掉檢查、藏住參數或強推的效果；value 是 undefined 代表取消設定。 */
function configProblem(key, value) {
  const name = key.toLowerCase();
  if (name === 'core.hookspath') {
    const normalized = value === undefined ? '' : value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (normalized === '.githooks') return undefined;
    return `core.hooksPath 只能是 .githooks，不改成別的、不取消${HOOKS}`;
  }
  if (value === undefined) return undefined;
  if (name === 'include.path' || /^includeif\..+\.path$/.test(name)) return `不用 ${key} 引入別的設定檔：引入的檔可以改掉 core.hooksPath${HOOKS}`;
  if (name.startsWith('alias.')) return `不新增 git alias：alias 可以把跳過檢查或強推的參數藏起來${HOOKS}`;
  if (/^remote\..+\.mirror$/.test(name) && !/^(false|no|off|0)$/i.test(value)) return '不設 remote.<名稱>.mirror：mirror 推送會強推、刪掉遠端的分支';
  if (/^remote\..+\.push$/.test(name) && value.startsWith('+')) return '不設以 + 開頭的 push refspec：加號等於 force push';
  return undefined;
}

/** git config 指令：讀的放行；改 core.hooksPath、alias、引入設定檔、--edit 擋下。 */
function inspectConfig(args, report) {
  const VALUE = ['file', 'blob', 'type', 'default', 'comment', 'value', 'url'];
  const ACTIONS = ['get', 'get-all', 'get-regexp', 'get-urlmatch', 'get-color', 'get-colorbool', 'replace-all', 'add', 'unset', 'unset-all',
    'rename-section', 'remove-section', 'list', 'edit'];
  // --show-origin、--show-scope、--name-only 只改顯示的樣子，不是「讀」：git config --show-scope 鍵 值 一樣會寫入。
  const FLAGS = ['global', 'system', 'local', 'worktree', 'includes', 'null', 'bool', 'int', 'bool-or-int', 'path', 'expiry-date', 'fixed-value', 'all', 'append', 'regexp',
    'show-origin', 'show-scope', 'name-only'];
  const SUBCOMMANDS = ['list', 'get', 'set', 'unset', 'rename-section', 'remove-section', 'edit'];
  const actions = new Set();
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (!word.startsWith('-') || word === '-') {
      // 新式的子指令（git config set …）寫在最前面。git 遇到第一個位置參數（鍵）就不再解析選項：
      // git config core.hooksPath --global 會把值設成「--global」，所以鍵後面的字都當成位置參數。
      if (!positionals.length && !actions.size && SUBCOMMANDS.includes(word)) { actions.add(word); continue; }
      positionals.push(...args.slice(i));
      break;
    }
    if (word.startsWith('--') && word.length > 2) {
      const [key, ...rest] = word.slice(2).split('=');
      const all = [...VALUE, ...ACTIONS, ...FLAGS];
      const names = all.includes(key) ? [key] : all.filter((name) => name.startsWith(key));
      for (const name of names) if (ACTIONS.includes(name)) actions.add(name);
      if (names.length === 1 && VALUE.includes(names[0]) && !rest.length) i++;
      continue;
    }
    if (/^-[a-zA-Z]/.test(word)) {
      // 短參數可以併在一起（-lz），-f 的檔名、-t 的型別可以直接接在後面（-f.git/config、-tpath）。
      for (let j = 1; j < word.length; j++) {
        const letter = word[j];
        if (letter === 'e') actions.add('edit');
        if (letter === 'l') actions.add('list');
        if (letter === 'f' || letter === 't') { if (j === word.length - 1) i++; break; }
      }
      continue;
    }
  }
  if (actions.has('edit')) return report('不用 git config --edit：編輯器可以改掉任何設定，包括 core.hooksPath；要改哪一項就直接寫出那一項');
  if (actions.has('rename-section') || actions.has('remove-section')) {
    if (positionals[0]?.toLowerCase() === 'core') report(`不刪改 core 這一段設定：裡面有 core.hooksPath${HOOKS}`);
    return;
  }
  if (actions.has('unset') || actions.has('unset-all')) {
    const problem = positionals[0] && configProblem(positionals[0], undefined);
    if (problem) report(problem);
    return;
  }
  const reading = ['get', 'get-all', 'get-regexp', 'get-urlmatch', 'get-color', 'get-colorbool', 'list'];
  if ([...actions].some((action) => reading.includes(action)) && !actions.has('add') && !actions.has('replace-all')) return;
  if (positionals.length >= 2) {
    const problem = configProblem(positionals[0], positionals[1]);
    if (problem) report(problem);
  }
}

/**
 * 拆開一個 git 指令：子指令前面的全域參數、子指令與它的參數。外層腳本（tools/cloud-guard/）也用這一份。
 * dirs 是每個 -C 的值；configs 是 -c、--config-env 設的 { key, value, from }；otherRepo：用 --git-dir 這類指到別的 repo。
 */
export function parseGit(words) {
  const dirs = [];
  const configs = [];
  let otherRepo = false;
  let execPath = false;
  const setting = (text, from) => {
    const at = text.indexOf('=');
    configs.push({ from, key: at < 0 ? text : text.slice(0, at), value: from === 'git --config-env' ? UNKNOWN : at < 0 ? 'true' : text.slice(at + 1) });
  };
  let i = 1;
  for (; i < words.length; i++) {
    const word = words[i];
    if (word === '-C') { dirs.push(words[++i]); continue; }
    if (word === '-c') { setting(words[++i] ?? '', 'git -c'); continue; }
    if (word.startsWith('-c') && word.length > 2) { setting(word.slice(2), 'git -c'); continue; }
    if (word === '--config-env' || word.startsWith('--config-env=')) {
      setting(word === '--config-env' ? (words[++i] ?? '') : word.slice('--config-env='.length), 'git --config-env');
      continue;
    }
    if (/^--(git-dir|work-tree)(=|$)/.test(word)) otherRepo = true;
    if (word.startsWith('--exec-path=')) execPath = true;
    if (['--git-dir', '--work-tree', '--namespace', '--super-prefix', '--attr-source', '--exec-path', '--list-cmds'].includes(word)) {
      if (word !== '--exec-path') i++;
      continue;
    }
    if (word.startsWith('-')) continue;
    break;
  }
  const sub = (words[i] ?? '').toLowerCase();
  const args = words.slice(i + 1);
  const key = sub === 'stage' ? 'add' : sub === 'fetch' ? 'pull' : sub;
  return { dirs, configs, otherRepo, execPath, sub, args, parsed: parseArgs(args, Object.hasOwn(SPECS, key) ? SPECS[key] : undefined) };
}

/** 一個 git 指令。gitDirHere：這個指令前面設了 GIT_DIR 這類變數。 */
function inspectGit(words, state, report, gitDirHere = false) {
  const { dirs, configs, otherRepo: elsewhere, sub, args, parsed } = parseGit(words);
  const { has, positionals, flags } = parsed;
  const dir = dirs.reduce((base, target) => joinDir(base, target, state.literal), state.cwd);
  const otherRepo = elsewhere || state.gitDirEnv || gitDirHere;
  for (const { key, value, from } of configs) {
    const problem = configProblem(key, value);
    if (problem) report(`${from} ${problem}`);
  }

  // git log --grep --no-verify 這類只讀的內建指令，--no-verify 是要找的字，不是參數，放行。
  // 其他的都擋，包括看不到內容的 alias（git ci --no-verify）與外掛的指令。
  if (!NO_VERIFY_IS_TEXT.has(sub) && flags.some((flag) => isNoVerify(flag.raw))) {
    report(`不用 --no-verify 跳過 hook${HOOKS}`);
  }

  switch (sub) {
    case 'add':
    case 'stage':
      if (has('A', 'all', 'no-ignore-removal') || has('u', 'update') || positionals.some((path) => WHOLE_TREE.has(path))) {
        report('只 stage 自己改過的檔案，逐一寫出路徑，不用 git add -A / . / -u' + SHARED);
      }
      break;
    case 'commit':
      if (has('n')) report(`不用 git commit -n 跳過 pre-commit${HOOKS}`);
      if (has('a', 'all')) report('不用 git commit -a，先只 stage 自己改過的檔案' + SHARED);
      if (positionals.some((path) => WHOLE_TREE.has(path))) report('不用 git commit . 一次提交整個資料夾，先只 stage 自己改過的檔案' + SHARED);
      break;
    case 'push':
      if (has('f', 'force', 'force-with-lease', 'force-if-includes') || positionals.some((ref) => ref.startsWith('+'))) {
        report('不使用 force push（--force、-f、--force-with-lease，或以 + 開頭的分支）：會蓋掉別人已經推上去的工作');
      }
      if (has('', 'mirror')) report('不用 git push --mirror：會強推並刪掉遠端上別人的分支');
      if (has('', 'prune')) report('不用 git push --prune：會刪掉遠端上別人的分支');
      break;
    case 'reset':
      if (has('', 'hard')) report('git reset --hard 會丟掉其他 session 未提交的修改' + SHARED);
      break;
    case 'clean': {
      // -n、--dry-run 只列出會刪的檔，不刪；git 照最後寫的算，後面又寫了 --no-dry-run 就會刪。
      const dry = flags.filter((flag) => flag.short === 'n' || flag.long?.includes('dry-run') || /^--no-d/.test(flag.raw)).at(-1);
      if (has('f', 'force') && !(dry && !/^--no-d/.test(dry.raw))) report('git clean -f 會刪掉其他 session 的新檔案' + SHARED);
      break;
    }
    case 'checkout':
    case 'restore':
      if (positionals.some((path) => WHOLE_TREE.has(path))) report('不要一次還原整個資料夾，其他 session 可能有未提交的修改' + SHARED);
      if (sub === 'checkout' && has('f', 'force')) report('不用 git checkout -f：會丟掉其他 session 未提交的修改' + SHARED);
      break;
    case 'switch':
      if (has('f', 'force', 'discard-changes')) report('不用 git switch -f / --discard-changes：會丟掉其他 session 未提交的修改' + SHARED);
      break;
    case 'stash': {
      const action = args.find((word) => !word.startsWith('-'));
      if (action !== 'list' && action !== 'show') report('不要 stash，會把其他 session 未提交的修改一起收走' + SHARED);
      break;
    }
    case 'config':
      inspectConfig(args, report);
      break;
    case 'am':
      // git am 做出的 commit 不跑 pre-commit；停下、放棄、看目前的 patch 不做 commit，放行。
      if (!has('', 'abort', 'quit', 'show-current-patch')) report(`不用 git am 套用 patch：做出的 commit 不會跑 pre-commit 的檢查。改用 git apply，再 git add、git commit${HOOKS}`);
      break;
    case 'commit-tree':
    case 'fast-import':
      report(`不用 git ${sub} 直接做出 commit：不會跑提交前的檢查${HOOKS}`);
      break;
    case 'send-pack':
    case 'http-push':
      report(`不用 git ${sub} 直接送到遠端：git 不會跑 pre-push 的外流檢查。改用 git push${HOOKS}`);
      break;
    default:
  }
  if (['commit', 'merge', 'pull', 'push'].includes(sub)) {
    if (otherRepo) report(selfFix(`commit、merge、pull、push 不搭配 --git-dir、--work-tree 或 GIT_DIR、GIT_WORK_TREE：看不出用的是哪個 repo 的設定，提交前的檢查可能不會跑。先 cd 到那個 repo 再做`));
    requireHooks(state, dir, report);
  }
}

/**
 * 這段指令走過的每個資料夾都查 core.hooksPath（hook 收到的資料夾、每個 cd 的目的地、這次的 -C）：括號、管線、if 裡的 cd 不一定生效，
 * cd 也可能失敗，追不準真正的位置，就每個可能的位置都查。cd 後面是變數時，查得到的只有之前走過的資料夾。
 */
function requireHooks(state, dir, report) {
  const dirs = new Set(state.visited);
  if (dir !== undefined) dirs.add(dir);
  for (const candidate of dirs) {
    if (!state.checked.has(candidate)) state.checked.set(candidate, state.repoCheck(candidate));
    const problem = state.checked.get(candidate);
    if (problem) report(selfFix(problem));
  }
}

/** gh 會順便推分支（或改遠端分支）的指令：和 git push 一樣先查 core.hooksPath（新 clone 沒設時提醒）。 */
function ghPushes(words) {
  const sub = words[1];
  const action = ghAction(words, 2);
  const has = (...flags) => words.some((w) => flags.includes(w) || flags.some((f) => f.startsWith('--') && w.startsWith(`${f}=`)));
  if (sub === 'pr' && ['create', 'new', 'checkout', 'co'].includes(action)) return true;
  if (sub === 'pr' && action === 'merge' && has('--delete-branch', '-d')) return true;
  if (sub === 'repo' && action === 'create' && has('--push')) return true;
  if (sub === 'repo' && action === 'sync') return true;
  return false;
}

/** -C 與 cd 的資料夾；裡面有變數或指令替換時不知道，回傳 undefined。literal：shell 已經展開過的字，照字面用。 */
function joinDir(base, target, literal = false) {
  if (literal) return target === undefined || base === undefined ? undefined : resolve(base, target);
  if (target === undefined || target === '-' || target.includes(UNKNOWN) || /[$%]/.test(target)) return undefined;
  const expanded = target === '~' || target.startsWith('~/') ? join(homedir(), target.slice(1)) : target;
  if (isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)) return expanded;
  return base === undefined ? undefined : resolve(base, expanded);
}

/** gh 子指令的第一個位置參數：跳過 -R/--repo 與它的值、其他參數。 */
function ghAction(words, from) {
  for (let i = from; i < words.length; i++) {
    const word = words[i];
    if (word === '-R' || word === '--repo') { i++; continue; }
    if (!word.startsWith('-')) return word;
  }
  return undefined;
}

/** 看不出內容的字：有變數、指令替換或 %VAR%。 */
const unknownText = (word) => word.includes(UNKNOWN) || /[$%]/.test(word);

/**
 * 不會改到檔案內容的指令：gh 讀檔送出的同一段指令裡只有這些（加上不寫檔的重導向），hook 讀到的才一定是送出的內容。
 * 刪檔、建資料夾不改內容：檔不見了 gh 讀不到，不會送出別的東西。不在表裡的指令（直譯器、腳本、cp、tee…）都當成可能改檔。
 * sort（-o）、uniq（第二個檔）會寫檔，不在表裡。
 */
const KEEPS_FILES = new Set([
  'cd', 'pushd', 'popd', 'chdir', 'set-location', 'sl', 'push-location', 'pop-location', 'pwd', 'get-location',
  'echo', 'printf', 'write-output', 'write-host', 'true', 'false', ':', 'test', '[', '[[', 'sleep', 'start-sleep', 'wait',
  'ls', 'dir', 'get-childitem', 'cat', 'type', 'get-content', 'head', 'tail', 'wc', 'grep', 'rg', 'cut', 'tr', 'jq', 'less', 'more', 'which', 'where', 'get-command',
  'out-null', 'out-host', 'select-object', 'select-string', 'measure-object', 'format-list', 'format-table',
  'rm', 'del', 'erase', 'remove-item', 'unlink', 'rmdir', 'rd', 'mkdir', 'md',
  'export', 'declare', 'typeset', 'local', 'readonly', 'set', 'unset',
]);
/** 不改工作樹檔案的 git 子指令。 */
const GIT_KEEPS_FILES = new Set(['status', 'log', 'diff', 'show', 'push', 'fetch', 'rev-parse', 'remote', 'ls-files', 'ls-remote', 'add', 'commit', 'branch', 'describe', 'blame', 'grep', 'shortlog']);
/** 改本機檔案的 gh 動作。 */
const GH_LOCAL_WRITES = new Set(['checkout', 'download', 'clone', 'sync']);
/** 不寫檔的重導向目標：檔案描述子、/dev/null 這類。 */
const NO_FILE = /^(\d+|-|\/dev\/(null|stdout|stderr)|\$null|nul)$/i;

/**
 * 這個指令會不會改到檔案的內容：寫檔的重導向，或不在 KEEPS_FILES 的程式。bash -c、eval 這類只是執行裡面的指令，裡面的指令另外算。
 * 帶路徑的程式（./test、bin/cat）是專案或別處的檔，不是表裡的那個指令，算可能改檔。
 */
function changesFiles(words, command) {
  if (command.redirects.some((redirect) => redirect.op.includes('>') && !NO_FILE.test(redirect.target))) return true;
  if (!words.length) return false;
  if (/[\\/]/.test(words[0])) return true;
  const program = programName(words[0]);
  const args = words.slice(1);
  if (KEEPS_FILES.has(program)) return false;
  if (program === 'git') {
    let j = 0;
    while (j < args.length && args[j].startsWith('-')) j += /^-[Cc]$/.test(args[j]) ? 2 : 1;
    return !GIT_KEEPS_FILES.has(args[j]) || args.some((word) => word.startsWith('--output'));
  }
  if (program === 'gh') return GH_LOCAL_WRITES.has(ghAction(words, 2));
  if (['eval', 'invoke-expression', 'iex'].includes(program)) return false;
  if (SHELLS.has(program)) {
    // -c 的字串、從輸入讀到看得到的指令（heredoc、echo … |）會拆開來一個一個看；
    // 執行腳本檔（bash x.sh）、從看不到的輸入讀腳本（bash < x.sh、cat x.sh | bash、bash -s < x.sh）算可能改檔。
    const first = args.findIndex((word) => !word.startsWith('-') && !word.startsWith('+'));
    if (args.slice(0, first < 0 ? args.length : first).some((word) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(word))) return false;
    return first >= 0 || stdinText(command) === undefined;
  }
  if (program === 'pwsh' || program === 'powershell') return !args.some((word) => /^-(c|co|com|comm|comma|comman|command|e|ec|en|enc|encodedcommand)$/i.test(word));
  if (program === 'cmd') return !args.some((word) => /^\/[ck]$/i.test(word));
  return true;
}

/** gh 只讀的動作：不送文字上 GitHub。 */
const GH_READ = new Set(['list', 'view', 'status', 'diff', 'checks', 'checkout', 'browse', 'download', 'watch', '--help', '-h']);
/** gh 的參數裡，值是檔名、要讀檔才知道送出什麼的。 */
const GH_FILE_FLAGS = new Set(['-F', '--body-file', '--input', '--notes-file']);
/** gh 的參數裡，值是會公開的文字：值是變數或指令替換時看不到內容。gh api 的 -t 是輸出格式，不算。 */
const GH_TEXT_FLAGS = new Set(['-t', '--title', '-b', '--body', '-n', '--notes', '--subject', '--description']);
const GH_API_TEXT_FLAGS = new Set(['-f', '--raw-field', '-F', '--field']);
/** gh 帶值的短參數字母，依子指令；短參數可以併在一起（-dF 檔名），同一個字母在別的子指令可能不帶值（review 的 -r、merge 的 -d）。 */
const GH_VALUE_SHORT = new Map([['api', 'XfFHqtp'], ['release', 'FntR'], ['comment', 'bFR'], ['review', 'bFR'], ['merge', 'AbFtR']]);
export const ghValueShort = (group, action) => GH_VALUE_SHORT.get(group) ?? (['pr', 'issue'].includes(group) ? GH_VALUE_SHORT.get(action) ?? 'abBcFHlmprRtT' : 'Fbnt');
/** 拆開一串短參數：第一個帶值的字母之後是值（-F=x 的 = 不算），後面沒字的話 value 是 undefined（值在下一個字）。都不帶值回傳 undefined。 */
function splitShort(word, letters) {
  const at = [...word].findIndex((letter, k) => k > 0 && letters.includes(letter));
  return at < 0 ? undefined : { name: `-${word[at]}`, value: word.length > at + 1 ? word.slice(at + 1).replace(/^=/, '') : undefined };
}
/** 訊息裡的檔名：帶著私人內容（家目錄的路徑、私人字詞）時不印出來。 */
const shownName = (name, words) => (scanText(name, { kind: 'message', words }).length ? '（檔名有私人內容，不印出來）' : name);
/** gh api -F 的一欄：key=@檔名 的值從檔案讀。 */
const fieldFile = (field) => /^([^=]*)=@(.*)$/s.exec(field);
/**
 * 看不到內容的文字：指令替換，或 $NAME、${NAME}、$1、$@、$*、%NAME% 這類變數與參數。拆開後分不出單引號裡的 $，
 * 所以單引號裡寫 $NAME、$5 一樣擋，訊息請 Claude 改用 --body-file。
 */
const hiddenText = (text) => text.includes(UNKNOWN) || /\$[A-Za-z_{0-9@*]|%[A-Za-z_]\w*%/.test(text);

/**
 * gh 送上 GitHub 的文字：每個參數都過外流的偵測器，--body-file、-F key=@檔 這類讀檔再掃。
 * 讀不到檔、看不到標準輸入的內容、文字的值是變數或指令替換時擋下，不放行。
 * gh api 的 GET 與 graphql 的查詢（不是 mutation）只讀，不掃；graphql 的 query 欄位本來就用 $owner 這類變數，不算看不到。
 */
function inspectGhText(words, state, report) {
  const hidden = (text) => !state.literal && hiddenText(text);
  const loaded = state.words(state.cwd);
  if (!loaded.matcher) return report(wordsProblem(loaded));
  const api = words[1] === 'api';
  const textFlags = api ? GH_API_TEXT_FLAGS : GH_TEXT_FLAGS;
  const takes = (name) => textFlags.has(name) || GH_FILE_FLAGS.has(name);
  const shorts = ghValueShort(words[1], ghAction(words, 2));
  const shown = (name) => shownName(name, loaded.matcher);
  const unseen = `gh 送上 GitHub 的文字裡有變數或指令替換，看不到內容，沒辦法做外流檢查：把文字直接寫出來，或寫進檔案用 --body-file 檔名（也可以 --body-file - 接有引號的 heredoc：<<'EOF'）`;
  const texts = [];
  const readText = (name) => {
    if (name === '-' || STDIN_FILE.test(name)) {
      const seen = ghStdin(state.command);
      if (seen.hidden) report(seen.hidden);
      else texts.push(['標準輸入', seen.text]);
      return;
    }
    const path = !state.literal && unknownText(name) ? undefined : joinDir(state.cwd, name, state.literal);
    if (path === undefined) return report(`gh 要送出的檔名 ${shown(name)} 是變數或在不知道的資料夾，沒辦法做外流檢查：把檔名直接寫出來`);
    state.reads?.push({ name, command: state.command });
    try {
      const read = readSent(path, shown(name));
      if (read.problem) report(read.problem); else texts.push([shown(name), read.text]);
    } catch { report(`讀不到 gh 要送出的檔 ${shown(name)}，沒辦法做外流檢查`); }
  };
  const args = words.slice(2);
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    let sent = [[`參數 ${i + 1}`, word]];
    // 參數的名字與值：--name=值、-b值（短參數的值接在後面）、-b 值。
    let flag = word;
    let value;
    if (word.startsWith('--') && word.includes('=')) { flag = word.slice(0, word.indexOf('=')); value = word.slice(flag.length + 1); }
    else if (/^-[A-Za-z]/.test(word)) {
      const short = splitShort(word, shorts);
      if (short) { flag = short.name; value = short.value; }
      if (short && value === undefined && args[i + 1] !== undefined) { value = args[++i]; sent.push([`參數 ${i + 1}`, value]); }
    } else if (takes(word) && args[i + 1] !== undefined) { value = args[++i]; sent.push([`參數 ${i + 1}`, value]); }
    // 檔名只給 gh 讀檔用，不會送出去：家目錄的路徑（~ 展開後帶使用者名稱）不算外流，內容由 readText 掃。欄位的名稱會送出去，照掃。
    const field = api && value !== undefined && ['-F', '--field'].includes(flag) ? fieldFile(value) : undefined;
    const file = field ? field[2] : value !== undefined && (flag === '--input' || !api && GH_FILE_FLAGS.has(flag)) ? value : undefined;
    if (file !== undefined) sent = field ? [[`參數 ${i + 1}`, field[1]]] : [];
    texts.push(...sent);
    if (value === undefined) continue;
    if (file !== undefined) readText(file);
    else if (api && GH_API_TEXT_FLAGS.has(flag)) { const at = value.indexOf('='); if (value.slice(0, at) !== 'query' && hidden(value.slice(at + 1))) report(unseen); }
    else if (textFlags.has(flag) && hidden(value)) report(unseen);
  }
  for (const [where, text] of texts) {
    for (const finding of scanText(text, { kind: 'message', words: loaded.matcher })) {
      report(`gh 送上 GitHub 的文字會公開，${describe(`gh 的 ${where}`, { ...finding, softOk: false })}`);
    }
  }
  return undefined;
}

/**
 * 拆開 gh api 的參數（api 之後的字）：method（沒寫就照 gh 的規則：有欄位或 --input 是 POST，不然是 GET）、endpoint、
 * fields（-f、-F 直接寫出來的欄位）、files（--input 與 -F 欄位=@檔 的檔名）、fromFile（值從檔案讀的欄位：名稱 → 檔名）、headers。外層腳本（tools/cloud-guard/）也用這一份。
 */
export function parseGhApi(args) {
  const VALUE_LONG = new Set(['--method', '--raw-field', '--field', '--header', '--input', '--jq', '--template', '--hostname', '--cache', '--preview']);
  let method;
  let endpoint;
  const fields = [];
  const files = [];
  const fromFile = new Map();
  const headers = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    let name = word;
    let value;
    if (word.startsWith('--') && word.includes('=')) { [name] = word.split('='); value = word.slice(name.length + 1); }
    else if (/^-[A-Za-z]/.test(word)) {
      // 短參數可以併在一起（-iX DELETE、-iXDELETE）。
      const short = splitShort(word, ghValueShort('api'));
      if (!short) continue;
      name = short.name;
      value = short.value ?? args[++i] ?? '';
    } else if (VALUE_LONG.has(word)) { value = args[++i] ?? ''; }
    else if (word.startsWith('-')) continue;
    else { if (endpoint === undefined) endpoint = word; continue; }
    if (name === '-X' || name === '--method') method = value.toUpperCase();
    if (name === '-H' || name === '--header') headers.push(value);
    if (['-f', '--raw-field'].includes(name)) fields.push(value);
    // -F key=@檔案：值從檔案讀（@- 是輸入）。
    if (['-F', '--field'].includes(name)) { const file = fieldFile(value); if (file) { files.push(file[2]); fromFile.set(file[1], file[2]); } else fields.push(value); }
    if (name === '--input') files.push(value);
  }
  return { method: method ?? (fields.length || files.length ? 'POST' : 'GET'), endpoint, fields, files, fromFile, headers };
}

/** gh：gh api 寫 contents、git 物件與 gist，gh gist、gh release 上傳檔案，都不經過 git 的檢查；送上 GitHub 的文字過偵測器。 */
function inspectGh(words, state, report) {
  const sub = words[1];
  const action = ghAction(words, 2);
  if (ghPushes(words)) requireHooks(state, state.cwd, report);
  // xargs 把輸入接成參數：送出的文字、子指令、gh api 的 -X 都可能從輸入來。看得出只讀的才放行。
  if (state.fromXargs && !(sub !== 'api' && sub && action && (GH_READ.has(action) || GH_READ.has(sub)))) {
    return report(selfFix('gh 經過 xargs 執行，參數從輸入來，看不到送出的內容，沒辦法做外流檢查：把參數直接寫出來，一次送一個'));
  }
  if (sub === 'gist' && action && !['list', 'view', 'clone', '--help', '-h'].includes(action)) report(`不用 gh gist 建立或修改 gist${DIRECT}`);
  if (sub === 'release' && ['create', 'upload', 'edit'].includes(action)) report(`不用 gh release 上傳檔案${DIRECT}`);
  if (sub !== 'api') {
    if (sub && action && !GH_READ.has(action) && !GH_READ.has(sub)) inspectGhText(words, state, report);
    return;
  }
  const { method, endpoint, fields, files } = parseGhApi(words.slice(2));
  const unknown = (text) => !state.literal && unknownText(text);
  if (unknown(method)) return report(selfFix(`gh api 的 -X 是變數，看不出是不是寫入：寫出 GET、POST 這些字`));
  if (method === 'GET' || method === 'HEAD' || endpoint === undefined) return;
  if (unknown(endpoint)) return report(selfFix(`gh api 寫入時，網址裡有變數或指令替換，看不出寫到哪裡：把網址直接寫出來`));
  const path = endpoint.replace(/^https?:\/\/[^/]+\//i, '').replace(/^\/+/, '');
  if (/^graphql$/i.test(path)) {
    let text = fields.filter((field) => field.startsWith('query=')).join('\n');
    for (const file of files) {
      if (file === '-' || STDIN_FILE.test(file)) { const seen = ghStdin(state.command); if (seen.hidden) return report(seen.hidden); text += seen.text; continue; }
      const path = unknown(file) ? undefined : joinDir(state.cwd, file, state.literal);
      if (path === undefined) return report(selfFix(`gh api graphql 的查詢檔名 ${shownName(file, state.words(state.cwd).matcher)} 是變數或在不知道的資料夾，看不到內容：先 cd 到寫得出來的資料夾，或把檔名直接寫出來`));
      state.reads?.push({ name: file, command: state.command });
      try {
        const read = readSent(path, shownName(file, state.words(state.cwd).matcher));
        if (read.problem) return report(selfFix(read.problem));
        text += read.text;
      } catch { return report(selfFix(`gh api graphql 的查詢檔 ${shownName(file, state.words(state.cwd).matcher)} 讀不到，看不到內容`)); }
    }
    // 查詢裡的 $owner 是 GraphQL 的變數；整個值只是 shell 的變數（query="$Q"）、有 ${…}（GraphQL 沒有這種寫法，一定是 shell 的變數）
    // 或有指令替換時，看不到查詢的內容。欄位整個是變數（-f "$KV"）或欄位名是變數時，可能就是 query，一樣看不到。
    // 其他欄位是查詢的變數值，裡面寫不了 mutation，不用看。
    const hidden = !state.literal && fields.some((field) => {
      const at = field.indexOf('=');
      if (hiddenText(at < 0 ? field : field.slice(0, at))) return true;
      const value = field.slice(at + 1);
      return field.slice(0, at) === 'query' && (value.includes('${') || !value.includes('{') && /[$%\u0001]/.test(value));
    });
    if (hidden || text.includes(UNKNOWN)) return report(selfFix(`gh api graphql 的查詢是變數或指令替換，看不到內容：把查詢直接寫出來，或寫進檔案用 -F query=@檔名`));
    if (/\b(createCommitOnBranch|mergeBranch|(create|update|delete)Refs?|(create|update|delete)Gist\w*)\b/i.test(text)) {
      // 查詢裡沒有 mutation 時多半只是搜尋這個字：附上改寫的方法。有 mutation 是真的寫入，不附。
      if (/\bmutation\b/i.test(text)) report(`不用 gh api graphql 在 GitHub 上建 commit 或改分支${DIRECT}`);
      else report(withHint(`不用 gh api graphql 在 GitHub 上建 commit 或改分支（查詢裡出現了 createRef 這類字）${DIRECT}`, '查詢如果只是讀取，只是裡面出現 createRef 這類字（例如搜尋它），就改寫查詢避開那個字，不用請使用者動手。'));
    }
    // mutation 會寫上 GitHub（留言、改 PR 說明），送出的文字過偵測器；只有查詢的不掃。
    if (/\bmutation\b/i.test(text)) inspectGhText(words, state, report);
    return;
  }
  inspectGhText(words, state, report);
  if (/^(repos|repositories)\//i.test(path) && /\/(contents|git|merges|merge-upstream|releases|pages|import)(\/|\?|$)/i.test(path) || /^gists(\/|\?|$)/i.test(path)) {
    report(`不用 gh api 直接寫檔、建 commit 或上傳檔案到 GitHub${DIRECT}`);
  }
}

/** 長參數可以縮寫（wget 的 --post-d、舊版 curl 的 --reques）：是不是 names 裡某一個的開頭。--data 這類開頭相同的一組，列最短的那個就好。 */
export const longFlag = (word, ...names) => {
  const name = /^--[a-z][a-z-]*/i.exec(word)?.[0].toLowerCase();
  return name !== undefined && name.length > 3 && names.some((full) => full.startsWith(name) || name.startsWith(`${full}-`));
};

/** curl 帶值的短參數；其他的字母、數字與 #、: 不帶值，可以併在一起（-sSX PUT）。 */
const CURL_VALUE = 'AbcCdDeEFHKmoPQrtTuUwxXyYz';
/** curl 的一串短參數裡有沒有 letter：有就回傳接在後面的字（沒有是空字串），沒有回傳 undefined。-o2026_data.json 的 d 是檔名，不算。 */
export function curlShort(word, letter) {
  if (!/^-[^-]/.test(word)) return undefined;
  const at = [...word].findIndex((one, k) => k > 0 && CURL_VALUE.includes(one));
  return at > 0 && word[at] === letter ? word.slice(at + 1) : undefined;
}

/** curl、wget、PowerShell 的 Invoke-WebRequest 等直接寫 GitHub API。 */
function inspectHttp(program, args, report) {
  if (!args.some((word) => /(^|[/.@\s])(api|uploads)\.github\.com\b/i.test(word))) return;
  let writes = false;
  // curl -G（--get）把 -d 的資料接在網址後面送 GET，只讀。只認單獨的 -G，或只由不帶值的短參數併成的（-sG）：-HGit… 是 -H 的值。
  // --next、-: 之後是另一個請求，-G 不帶過去；--no-get 取消 -G；-K（--config）的設定檔可能再加參數：有這些時不算只讀。
  const get = program === 'curl' && args.some((word) => word === '--get' || /^-[sSLfvikGNgjlnqR]*G[sSLfvikGNgjlnqR]*$/.test(word))
    && !args.some((word) => /^(--next|-:|--no-get|--config(=.*)?)$/.test(word) || /^-[A-Za-z]*K/.test(word));
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const lower = word.toLowerCase();
    if (program === 'curl') {
      const short = curlShort(word, 'X');
      if (short !== undefined) { const method = short || args[i + 1] || ''; if (!/^(GET|HEAD)$/i.test(method)) writes = true; }
      if (longFlag(word, '--request') && !lower.startsWith('--request-')) { const method = lower.includes('=') ? lower.split('=')[1] : (args[i + 1] ?? '').toLowerCase(); if (!/^(get|head)$/.test(method)) writes = true; }
      if (curlShort(word, 'F') !== undefined || curlShort(word, 'T') !== undefined || longFlag(word, '--form', '--upload-file', '--json')) writes = true;
      if (!get && (curlShort(word, 'd') !== undefined || longFlag(word, '--data'))) writes = true;
    } else if (program === 'wget') {
      if (longFlag(word, '--post-data', '--post-file', '--body-data', '--body-file')) writes = true;
      if (longFlag(word, '--method')) { const method = lower.includes('=') ? lower.split('=')[1] : (args[i + 1] ?? '').toLowerCase(); if (!/^(get|head)$/.test(method)) writes = true; }
    } else if (['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm'].includes(program)) {
      if (/^-(body|infile|form)$/.test(lower)) writes = true;
      if (lower === '-method' && !/^(get|head)$/i.test(args[i + 1] ?? '')) writes = true;
    } else if (/^(post|put|patch|delete)$/i.test(word) || /[^=]=|:=|@/.test(word) && !word.includes('://')) {
      writes = true;
    }
  }
  if (writes) report(`不用 ${program} 直接寫 GitHub 的 API${DIRECT}`);
}

/** 寫到 .git/config：重導向，或會改檔的指令。 */
function inspectGitConfigWrites(program, args, redirects, report) {
  const message = `不直接改 .git/config：core.hooksPath 等設定只用 git config 改${HOOKS}`;
  if (redirects.some((redirect) => redirect.op.startsWith('>') && GIT_CONFIG_FILE.test(redirect.target))) return report(message);
  const positionals = args.filter((word) => !word.startsWith('-'));
  const anyArg = ['rm', 'mv', 'truncate', 'ln', 'chmod', 'tee', 'remove-item', 'ri', 'del', 'erase', 'move-item', 'mi', 'move', 'rename-item', 'ren',
    'clear-content', 'clc', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni', 'shred', 'unlink'];
  const lastArg = ['cp', 'copy-item', 'cpi', 'copy', 'install', 'rsync', 'scp'];
  const inPlace = { sed: /^-([a-z]*i|-in-place)/, perl: /^-[a-z]*i/ };
  if (anyArg.includes(program) && args.some((word) => GIT_CONFIG_FILE.test(word))) return report(message);
  if (lastArg.includes(program) && GIT_CONFIG_FILE.test(positionals.at(-1) ?? '')) return report(message);
  if (Object.hasOwn(inPlace, program) && args.some((word) => inPlace[program].test(word)) && args.some((word) => GIT_CONFIG_FILE.test(word))) return report(message);
  if (program === 'dd' && args.some((word) => /^of=/.test(word) && GIT_CONFIG_FILE.test(word.slice(3)))) return report(message);
  return undefined;
}

/** GIT_CONFIG_COUNT、GIT_CONFIG_KEY_0 這類環境變數可以不留痕跡地改掉 core.hooksPath。 */
/** 變數設定：改 git 設定的擋下；回傳有沒有設 GIT_DIR、GIT_WORK_TREE。 */
function inspectAssigns(assigns, report, mode) {
  let gitDir = false;
  for (const { name } of assigns) {
    if (/^GIT_(DIR|WORK_TREE)$/i.test(name)) gitDir = true;
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/i.test(name)) report(`不用環境變數 ${name} 改 git 的設定：可以關掉 core.hooksPath${HOOKS}`);
    const problem = assignProblem(name, mode);
    if (problem) report(problem);
  }
  return gitDir;
}

/**
 * node -e、python -c 這類程式碼：整串文字比對。每條都要前面接著 git，只寫到 --no-verify、core.hooksPath 這些字
 * （例如改文件的腳本）不算；會誤擋同一行寫著 git 指令的文字。陣列寫法（spawnSync('git', ['push', '-f'])）先接成一串再比對。
 * 程式碼用變數拼出來的指令看不到，記在 docs/backlog.md〈已知的限制〉。
 */
function coarse(code, report) {
  const text = code.replace(/["'`]\s*,\s*\[?\s*["'`]/g, ' ');
  const git = String.raw`\bgit(?:\.exe)?["']?\s[^\n]*?`;
  const end = String.raw`(?=[\s"'\`\]),;)]|$)`;
  const rules = [
    [String.raw`${git}\badd\s+(-A\b|--all\b|\.${end}|-u\b|--update\b)`, '只 stage 自己改過的檔案，逐一寫出路徑，不用 git add -A / . / -u' + SHARED],
    [String.raw`${git}\bcommit\b[^\n]*\s-[a-z]*[an]`, '不用 git commit -a 或 -n' + SHARED],
    [String.raw`${git}\bpush\b[^\n]*(--force|--mirror|\s-[a-z]*f\b|\s\+\S)`, '不使用 force push'],
    [String.raw`${git}\breset\s[^\n]*--hard\b`, 'git reset --hard 會丟掉其他 session 未提交的修改' + SHARED],
    [String.raw`${git}\bclean\s[^\n]*-[a-z]*f`, 'git clean -f 會刪掉其他 session 的新檔案' + SHARED],
    [String.raw`${git}\b(checkout|restore)\s+(--\s+)?\.${end}`, '不要一次還原整個資料夾' + SHARED],
    [String.raw`${git}\bstash\b(?!\s+(list|show))`, '不要 stash，會把其他 session 未提交的修改一起收走' + SHARED],
    [String.raw`${git}--no-ve?r?i?f?y?\b`, `不用 --no-verify 跳過 hook${HOOKS}`],
    [String.raw`${git}(-c\s*["']?|config\b[^\n]*)core\.hooks_?path|GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)\s*=`, `不改 core.hooksPath${HOOKS}`],
    [String.raw`${git}\b(commit-tree|fast-import)\b`, `不直接做出 commit${HOOKS}`],
  ];
  for (const [pattern, reason] of rules) if (new RegExp(pattern, 'i').test(text)) report(withHint(`${reason}${CODE_TEXT}`, CODE_TEXT_HINT));
  // 私人字詞清單的環境變數與檔（word-list-rules.mjs）：不是 git 指令，改寫的方法照 WORD_HINTS。
  for (const reason of codeProblems(code)) report(reason);
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);
/** 會執行參數或輸入裡的程式碼的直譯器：程式碼整串比對（coarse）。 */
const INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node', 'python', 'python3', 'python2', 'py', 'pypy3', 'perl', 'ruby', 'php']);

/**
 * 只是轉手執行後面指令的前綴：value 是後面接一個值的參數，skip 是參數之後、指令之前還有幾個位置參數
 * （taskset 的 CPU 遮罩、chrt 的優先權、chroot 的資料夾）。不在表裡的參數當成不帶值。
 */
const PREFIX_WRAPPERS = {
  winpty: {}, setsid: {}, unshare: {}, firejail: {},
  setpriv: { value: /^--(reuid|regid|ruid|rgid|euid|egid|groups|inh-caps|ambient-caps|bounding-set|securebits|pdeathsig|selinux-label|apparmor-profile|landlock-access|landlock-rule)$/ }, 'dbus-run-session': {}, torsocks: {}, catchsegv: {}, valgrind: {},
  proxychains: { value: /^-f$/ }, proxychains4: { value: /^-f$/ }, pkexec: { value: /^--user$/ },
  taskset: { value: /^(-c|--cpu-list)$/, skip: 1 }, chrt: { value: /^(-T|-P|-D|--sched-runtime|--sched-period|--sched-deadline)$/, skip: 1 },
  faketime: { skip: 1 }, chroot: { value: /^--(userspec|groups)$/, skip: 1 },
  'xvfb-run': { value: /^(-[nsefp]|--(server-num|server-args|error-file|auth-file|xauth-protocol))$/ },
  strace: { value: /^-[oesSpuEaIbPXU]$/ }, ltrace: { value: /^-[oesSpuEaIbn]$/ }, nsenter: { value: /^-[tSG]$/ },
  numactl: { value: /^-[NmCpPi]$/ }, prlimit: { value: /^(-p|--pid)$/ },
  'systemd-run': { value: /^(-[puEMH]|--(unit|property|setenv|description|slice|uid|gid|working-directory|machine|host|nice|on-calendar))$/ },
};
/** -c 後面接一段指令字串的前綴：su -c '…'、flock 檔案 -c '…'、script -c '…'、script -qc '…'、su --command=…。 */
const SCRIPT_WRAPPERS = new Set(['su', 'sg', 'runuser', 'flock', 'script']);
/**
 * env 帶的變數設定：不以 - 開頭、含 = 的字都算，a.b=1、1=2、X+=1、=x、/x=1/y 也是（實測 env 都照跑後面的指令）。
 * bash 先展開大括號才交給它，名稱寫成 X{,}=1、{X,a}=1 也設到 X，名稱交給檢查的人展開。
 */
const WRAPPER_ASSIGN = /^(?!-)[^=]*=/;
/**
 * sudo 帶的變數設定：同上，但 / 開頭的字是要執行的程式（sudo /opt/a=b/git …），-- 之後也不再有設定（實測 sudo 1.9.15）。
 * sudo 把 =x 當成找不到的程式，這裡當成設定，只是多看後面的字。
 */
const SUDO_ASSIGN = /^(?![-/])[^=]*=/;
/**
 * 其他位置（指令的第一個字、nohup 這類轉手指令之後）：那個字會被當成程式執行，只有像 shell 設定的字（"X=1" git …）保守地當成設定跳過；
 * 路徑裡有 = 的程式（./a=b/git、C:\a=b\git.exe）是要檢查的指令，不能跳過。
 */
const SHELL_ASSIGN = /^[A-Za-z_{][\w{},]*=/;

/**
 * 去掉 sudo、env、nohup 這類只是轉手執行的前綴，回傳真正的指令；env -S、watch、su -c 的字串另外拆。
 * env 記下對環境變數做了什麼：unset 是拿掉的名稱（env -u），clear 是清空整個環境（env -i、env -、exec -c），print 是 env 後面沒接指令（印出整個環境）。
 */
function unwrap(words, assigns, nestedScripts, chdirs = [], via = new Set(), env = { unset: [], clear: false, print: false }) {
  let list = words;
  for (let guard = 0; guard < 10 && list.length; guard++) {
    // 轉手的指令之後像 shell 設定的字（nohup X=1 git …）：一樣檢查。env、sudo 自己的設定在各自的分支裡看。
    while (list.length > 1 && SHELL_ASSIGN.test(list[0])) {
      assigns.push({ name: list[0].split('=')[0], value: list[0].slice(list[0].indexOf('=') + 1) });
      list = list.slice(1);
    }
    const name = programName(list[0]);
    let j = 1;
    if (name === 'sudo' || name === 'doas') {
      // sudo 的參數與設定可以交錯（sudo A=1 -u 使用者 指令）；-- 之後第一個字就是指令。
      while (j < list.length) {
        const word = list[j];
        if (word === '--') { j++; break; }
        if (word.startsWith('-')) j += /^(-[ugCDhprtUT]|--(user|group|other-user|close-from|chdir|host|prompt|role|type|command-timeout))$/.test(word) ? 2 : 1;
        else if (name === 'sudo' && SUDO_ASSIGN.test(word)) { assigns.push({ name: word.split('=')[0], value: word.slice(word.indexOf('=') + 1) }); j++; }
        else break;
      }
    } else if (name === 'env') {
      while (j < list.length) {
        const word = list[j];
        if (word === '-S' || word === '--split-string') { nestedScripts.push({ text: list.slice(j + 1).join(' '), mode: 'bash' }); return []; }
        if (/^(-C|--chdir)$/.test(word) || word.startsWith('--chdir=')) { chdirs.push(word.startsWith('--chdir=') ? word.slice(8) : list[j + 1]); j += word.includes('=') ? 1 : 2; }
        else if (word === '-' || (word.length >= 10 && '--ignore-environment'.startsWith(word))) { env.clear = true; j++; }
        else if (/^--u(n(s(et?)?)?)?(=|$)/.test(word)) {
          // --unset 名稱、--unset=名稱，以及 GNU 接受的縮寫（--uns）。
          env.unset.push(word.includes('=') ? word.slice(word.indexOf('=') + 1) : list[j + 1]);
          j += word.includes('=') ? 1 : 2;
        } else if (/^-[^-]/.test(word)) {
          // 併在一起的短參數：-i、-iu 名稱、-uNAME、-vC 資料夾。u、C、S 帶一個值，接在後面或是下一個字；i 清空整個環境。
          let k = 1;
          for (; k < word.length && !'uCS'.includes(word[k]); k++) if (word[k] === 'i') env.clear = true;
          if (k === word.length) { j++; continue; }
          const attached = word.slice(k + 1);
          if (word[k] === 'S') { nestedScripts.push({ text: [...(attached ? [attached] : []), ...list.slice(j + 1)].join(' '), mode: 'bash' }); return []; }
          (word[k] === 'u' ? env.unset : chdirs).push(attached || list[j + 1]);
          j += attached ? 1 : 2;
        } else if (word.startsWith('-')) j++;
        else if (WRAPPER_ASSIGN.test(word)) { assigns.push({ name: word.split('=')[0], value: word.slice(word.indexOf('=') + 1) }); j++; }
        else break;
      }
      // env 後面沒接指令：印出整個環境（env --help、--version 只印說明）。
      if (j >= list.length && !list.slice(1).some((word) => /^--(help|version)$/.test(word))) env.print = true;
    } else if (name === 'command' || name === 'builtin') {
      if (list[1] === '-v' || list[1] === '-V') return [];
      while (j < list.length && list[j].startsWith('-')) j++;
    } else if (['exec', 'nohup', 'time', 'chronic', 'unbuffer', 'caffeinate'].includes(name)) {
      while (j < list.length && list[j].startsWith('-')) {
        // bash 的 exec -c：用空的環境執行。
        if (name === 'exec' && /^-[a-z]*c/.test(list[j])) env.clear = true;
        j += list[j] === '-a' || (name === 'caffeinate' && /^-[tw]$/.test(list[j])) ? 2 : 1;
      }
    } else if (name === 'nice' || name === 'ionice') {
      while (j < list.length && list[j].startsWith('-')) j += /^-(n|c)$/.test(list[j]) ? 2 : 1;
    } else if (name === 'timeout') {
      while (j < list.length && list[j].startsWith('-')) j += /^(-s|-k|--signal|--kill-after)$/.test(list[j]) ? 2 : 1;
      j++;
    } else if (name === 'stdbuf') {
      while (j < list.length && list[j].startsWith('-')) j += /^-[ioe]$/.test(list[j]) ? 2 : 1;
    } else if (name === 'xargs') {
      via.add('xargs');
      while (j < list.length && list[j].startsWith('-')) j += /^(-[IinLPdEsa]|--(max-args|max-lines|max-procs|max-chars|delimiter|eof|arg-file|process-slot-var))$/.test(list[j]) ? 2 : 1;
    } else if (Object.hasOwn(PREFIX_WRAPPERS, name)) {
      const { value, skip = 0 } = PREFIX_WRAPPERS[name];
      let gotValue = false;
      while (j < list.length && list[j].startsWith('-')) {
        if (list[j] === '--') { j++; break; }
        if (value?.test(list[j])) { gotValue = true; j += 2; } else j++;
      }
      // taskset -c 0 指令：CPU 清單已經用 -c 給了，後面就是指令。
      if (!(name === 'taskset' && gotValue)) j += skip;
    } else if (name === 'watch') {
      // watch 把後面的字接起來交給 sh -c 執行。
      while (j < list.length && list[j].startsWith('-')) j += /^(-n|--interval|-q|--equexit)$/.test(list[j]) ? 2 : 1;
      nestedScripts.push({ text: list.slice(j).join(' '), mode: 'bash' });
      return [];
    } else if (name === 'gdb') {
      const at = list.indexOf('--args');
      if (at < 0) return [];
      j = at + 1;
    } else if (SCRIPT_WRAPPERS.has(name)) {
      // -c 可以併在短參數的最後（script -qc '…'），也可以直接接在後面（-c'…'、--command=…）。找到就把後面那段當指令拆開看。
      const script = (at) => {
        const word = list[at] ?? '';
        if (word === '--command' || /^-[A-Za-z]*c$/.test(word)) return list[at + 1] ?? '';
        if (word.startsWith('--command=')) return word.slice('--command='.length);
        const attached = /^-[A-Za-z]*?c(.+)$/.exec(word);
        return attached && !word.startsWith('--') ? attached[1] : undefined;
      };
      // 找 -c 的範圍不含被轉手的指令自己的參數（git -c a.b=c、git switch -fc）：flock 的參數都在鎖檔前面，-c 只能是鎖檔後面那一個字；
      // runuser 的 -- 後面是指令（-u 使用者 -- 指令…），或是交給 shell 的參數（使用者 -- -c '…'）。
      let end = list.length;
      if (name === 'flock') {
        while (j < list.length && list[j].startsWith('-')) j += /^-(w|E|-timeout|-conflict-exit-code)$/.test(list[j]) ? 2 : 1;
        end = Math.min(list.length, j + 2);
      }
      const dashes = name === 'runuser' ? list.indexOf('--') : -1;
      if (dashes >= 0) end = dashes;
      for (let k = 1; k < end; k++) {
        const text = script(k);
        if (text !== undefined) { nestedScripts.push({ text, mode: 'bash' }); return []; }
      }
      if (dashes >= 0) {
        const text = script(dashes + 1);
        if (text !== undefined) { nestedScripts.push({ text, mode: 'bash' }); return []; }
        return list.slice(dashes + 1);
      }
      if (name === 'flock') {
        j++;
      } else if (name === 'sg') {
        // sg 群組 指令…：後面的字接起來交給 sh -c。
        nestedScripts.push({ text: list.slice(2).join(' '), mode: 'bash' });
        return [];
      } else {
        return [];
      }
    } else if (name === 'start-process' || name === 'saps' || (name === 'start' && list.slice(1).some((word) => /^-(filepath|argumentlist)$/i.test(word)))) {
      // PowerShell 的 Start-Process 程式 -ArgumentList 'a','b'：程式與參數另外組起來看。
      let program;
      const argList = [];
      for (let k = 1; k < list.length; k++) {
        const word = list[k];
        if (/^-(filepath|fi|f)$/i.test(word)) { program = list[++k]; continue; }
        if (/^-(argumentlist|args|a)$/i.test(word)) { argList.push(...(list[++k] ?? '').split(/[\s,]+/).filter(Boolean)); continue; }
        if (/^-(workingdirectory|wo|credential|redirectstandard\w+|windowstyle|verb)$/i.test(word)) { k++; continue; }
        if (word.startsWith('-')) continue;
        if (program === undefined) program = word; else argList.push(...word.split(/[\s,]+/).filter(Boolean));
      }
      return program === undefined ? [] : [program, ...argList];
    } else if (name === 'start') {
      // cmd 的 start ["標題"] [/b /wait …] 程式 參數。
      while (j < list.length && (list[j].startsWith('/') || list[j] === '')) j++;
    } else {
      return list;
    }
    list = list.slice(j);
  }
  return list;
}

/**
 * 私人字詞清單（word-list-rules.mjs）：指令的字、變數設定的值、重導向的目標與會展開的 heredoc 都看。
 * words 是去掉 sudo、env 這類前綴之後的指令，env 是 unwrap 記下的環境變數變化。
 */
function inspectWordList(command, words, assigns, env, cwd, mode, report) {
  const targets = command.redirects.map((redirect) => redirect.target);
  const texts = [...command.words, ...targets, ...assigns.map((assign) => assign.value), ...(command.stdinLive ? [command.stdin] : [])];
  for (const reason of new Set([...command.words, ...targets].map((word) => touchesWordList(word, cwd, mode)).filter(Boolean))) report(reason);
  if (texts.some(usesSecretValue) || [...command.words, ...targets].some((word) => isEnvironFile(word, mode)) || env.print) report(WORD_ENV_SHOWN);
  if (mode === 'bash' && texts.some(usesInArithmetic)) report(WORD_LIST);
  if (mode === 'bash' && texts.some(usesIndirect)) report(WORD_INDIRECT);
  if (env.clear || env.unset.some((name) => isWordsVar(name ?? '', mode))) report(WORD_ENV_GONE);
  const problem = words.length ? builtinProblem(programName(words[0]), words.slice(1), mode) : undefined;
  if (problem) report(problem);
}

/** 一個拆好的指令。 */
function inspect(command, shellState, depth, report, mode = 'bash') {
  let state = shellState;
  if (depth > 8) return report('指令包了太多層，看不懂');
  const assigns = [...command.assigns];
  const nestedScripts = [];
  const chdirs = [];
  const via = new Set();
  const env = { unset: [], clear: false, print: false };
  let words = unwrap(command.words, assigns, nestedScripts, chdirs, via, env);
  inspectWordList(command, words, assigns, env, state.cwd, mode, report);
  state.changes?.push({ command, program: words[0] === undefined ? '' : programName(words[0]), writes: changesFiles(words, command) });
  // env -C 資料夾：只對這一個指令生效。
  for (const target of chdirs) {
    const cwd = joinDir(state.cwd, target);
    state = { ...state, cwd, visited: cwd === undefined ? state.visited : [...state.visited, cwd] };
  }
  for (const script of nestedScripts) inspectScript(script.text, script.mode, state, depth + 1, report);
  if (words[0] && ['export', 'declare', 'typeset', 'local', 'readonly', 'setx', 'set'].includes(programName(words[0]))) {
    for (const word of words.slice(1)) {
      const at = word.indexOf('=');
      // export X+=…、declare X[0]=…：名稱去掉 + 與陣列的索引。
      if (at > 0) assigns.push({ name: word.slice(0, at).replace(/\+$/, '').replace(/\[.*\]$/, ''), value: word.slice(at + 1) });
      else if (programName(words[0]) === 'setx' && /^[A-Za-z_]/.test(word)) assigns.push({ name: word, value: '' });
    }
  }
  // export GIT_DIR=…、單獨一行的 GIT_DIR=…、PowerShell 的 $env:GIT_DIR = … 之後的指令都受影響；GIT_DIR=… git commit 只影響這一個指令。
  const gitDir = inspectAssigns(assigns, report, mode);
  const persistent = mode !== 'bash' || !words.length || ['export', 'declare', 'typeset', 'readonly', 'setx', 'set'].includes(programName(words[0]));
  if (gitDir && persistent) state.gitDirEnv = true;
  if (!words.length) {
    inspectGitConfigWrites('', [], command.redirects, report);
    return;
  }
  const program = programName(words[0]);
  const args = words.slice(1);
  inspectGitConfigWrites(program, args, command.redirects, report);

  if (program === 'git') return inspectGit(words, state, report, gitDir);
  if (program === 'gh') return inspectGh(words, { ...state, command, fromXargs: via.has('xargs') }, report);
  if (['curl', 'wget', 'http', 'https', 'xh', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm'].includes(program)) return inspectHttp(program, args, report);
  if (['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location', 'popd', 'pop-location'].includes(program)) {
    // popd、cd - 回到哪裡不追：之後的相對路徑當成不知道，已經走過的資料夾照樣會查。
    const target = program.startsWith('pop') ? '-' : (args.find((word) => !/^-./.test(word)) ?? '~');
    state.cwd = joinDir(state.cwd, target);
    if (state.cwd !== undefined) state.visited.push(state.cwd);
    return undefined;
  }
  if (program === 'eval') return inspectScript(args.join(' '), 'bash', state, depth + 1, report);
  if (program === 'invoke-expression' || program === 'iex') {
    return inspectScript(args.filter((word) => !/^-command$/i.test(word)).join(' '), 'pwsh', state, depth + 1, report);
  }
  if (SHELLS.has(program)) {
    let withC = false;
    let file;
    for (let j = 0; j < args.length; j++) {
      const word = args[j];
      if (word === '--') { if (withC) return inspectScript(args[j + 1] ?? '', 'bash', state, depth + 1, report); file = args[j + 1]; break; }
      if (/^[-+][oO]$/.test(word) || word === '--rcfile' || word === '--init-file') { j++; continue; }
      if (/^-[a-zA-Z]+$/.test(word)) { if (word.includes('c')) withC = true; continue; }
      if (word.startsWith('-') || word.startsWith('+')) continue;
      if (withC) return inspectScript(word, 'bash', state, depth + 1, report);
      file = word;
      break;
    }
    // 沒有 -c 也沒有腳本檔：從輸入讀指令（bash <<'EOF' …、echo … | sh）。
    const text = file === undefined || file === '-' ? stdinText(command) : undefined;
    if (text !== undefined) inspectScript(text, 'bash', state, depth + 1, report);
    return undefined;
  }
  if (program === 'pwsh' || program === 'powershell') {
    for (let j = 0; j < args.length; j++) {
      const lower = args[j].toLowerCase();
      if (/^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/.test(lower)) {
        const text = Buffer.from(args[j + 1] ?? '', 'base64').toString('utf16le');
        return inspectScript(text, 'pwsh', state, depth + 1, report);
      }
      if (/^-(c|co|com|comm|comma|comman|command)$/.test(lower)) return inspectScript(args.slice(j + 1).join(' '), 'pwsh', state, depth + 1, report);
      if (/^-(f|fi|fil|file)$/.test(lower)) return undefined;
      if (lower.startsWith('-')) { if (/^-(executionpolicy|ep|ex|workingdirectory|wd|configurationname|outputformat|of|inputformat|if|windowstyle|w|settingsfile|version|v|custompipename|psconsolefile)$/.test(lower)) j++; continue; }
      return inspectScript(args.slice(j).join(' '), 'pwsh', state, depth + 1, report);
    }
    return undefined;
  }
  if (program === 'cmd') {
    const at = args.findIndex((word) => /^\/[ck]$/i.test(word));
    if (at >= 0) inspectScript(args.slice(at + 1).join(' '), 'cmd', state, depth + 1, report);
    return undefined;
  }
  if (INTERPRETERS.has(program)) {
    // 程式碼在腳本檔之前的參數裡（-e、-pe、-lne、--eval=…、-e'…'）：每個參數連同它後面那個字整串比對，
    // 參數會不會帶值不用一個一個記。腳本檔（第一個不是參數值的字）之後是給程式的資料，不比對。
    // 沒有程式碼也沒有腳本檔（只有參數，或寫了 -）時，程式從輸入讀：heredoc、echo … | node 的內容一樣比對。
    const options = [];
    for (let j = 0; j < args.length; j++) {
      const word = args[j];
      if (word === '--' || !word.startsWith('-') || word === '-') break;
      options.push(word);
      if (!word.includes('=') && j + 1 < args.length && !args[j + 1].startsWith('-')) options.push(args[++j]);
    }
    coarse(options.join(' '), report);
    if (!args.some((word) => !word.startsWith('-')) || args.includes('-')) coarse(stdinText(command) ?? '', report);
    return undefined;
  }
  if (program === 'deno' && args[0] === 'eval') return coarse(args.slice(1).join(' '), report);
  if (program === 'find') {
    for (let j = 0; j < args.length; j++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[j])) continue;
      const end = args.findIndex((word, k) => k > j && (word === ';' || word === '+'));
      inspect({ words: args.slice(j + 1, end < 0 ? args.length : end), assigns: [], redirects: [] }, state, depth + 1, report);
      j = end < 0 ? args.length : end;
    }
  }
  return undefined;
}

/** 指令從輸入讀到的文字：heredoc、here-string，或用 | 接過來的 echo、printf、cat <<EOF。不知道時回傳 undefined。 */
function stdinText(command) {
  if (command.stdin !== undefined) return command.stdin;
  const from = command.stdinFrom;
  if (!from?.words?.length) return undefined;
  const name = programName(from.words[0]);
  if (['echo', 'printf', 'write-output', 'write-host'].includes(name)) return from.words.slice(1).filter((word) => !/^-[neE]+$/.test(word)).join(' ');
  if (['cat', 'type', 'get-content'].includes(name)) return from.stdin;
  return undefined;
}

/** 讀標準輸入的檔名：和 - 一樣。 */
const STDIN_FILE = /^\/dev\/(stdin|fd\/0)$|^\/proc\/[^/]+\/fd\/0$/;
/**
 * gh 要讀來送出的檔：回傳 { text }，看不到內容時回傳 { problem }；讀不到時丟出錯誤。
 * 只讀一般的檔：裝置、管線、資料夾（/dev/fd/3、連到 /dev/stdin 的連結）執行時才知道內容。
 * 只認 UTF-8：UTF-16 這類照 UTF-8 讀是亂碼，偵測器比對不到，gh 卻照位元組送出。
 */
function readSent(path, name) {
  if (!statSync(path).isFile()) return { problem: `gh 要送出的 ${name} 不是一般的檔（裝置、管線或資料夾），內容執行時才知道，沒辦法做外流檢查：把內容寫進一般的檔再送` };
  const bytes = readFileSync(path);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.includes('\0')) return { text };
  } catch { /* 不是 UTF-8 */ }
  return { problem: `gh 要送出的 ${name} 不是 UTF-8 的文字（例如 UTF-16），偵測器看不懂，沒辦法做外流檢查：存成 UTF-8 再送` };
}

/** 會展開的輸入（沒加引號的 heredoc、here-string）裡看不到內容的部分：變數、指令替換、反引號；\$、\` 是跳脫，不算。 */
const liveHidden = (text) => text.includes(UNKNOWN) || /\$[A-Za-z_{(0-9@*#?!$-]|`/.test(text.replace(/\\[\\$`]/g, ''));
const STDIN_UNKNOWN = '看不到 gh 從標準輸入送出的文字，沒辦法做外流檢查：改用 --body 或 --body-file';
const STDIN_HIDDEN = selfFix(`gh 從標準輸入送出的文字裡有變數、指令替換、跳脫字元或 printf 的格式，執行時才知道內容，沒辦法做外流檢查：改用有引號的 heredoc（<<'EOF'），或寫進檔案用 --body-file 檔名`);

/**
 * gh 從標準輸入送出的文字：{ text } 是送出的內容，{ hidden } 是看不到時擋下的原因。
 * 有引號的 heredoc 照字送出；沒加引號的 heredoc、here-string 會展開；echo 的跳脫、printf 的格式只認最簡單的寫法（printf '%s\n' 文字）。
 * 管線前面是一組指令時只知道最後一個；指令自己有 < 時，標準輸入是那個檔，不是 heredoc 或管線（最後一個重導向算數）：都當成看不到。
 */
function ghStdin(command) {
  if (command.stdinGroup || command.redirects.some((redirect) => redirect.op.startsWith('<'))) return { hidden: STDIN_UNKNOWN };
  if (command.stdin !== undefined) return command.stdinLive && liveHidden(command.stdin) ? { hidden: STDIN_HIDDEN } : { text: command.stdin };
  const from = command.stdinFrom;
  if (!from?.words?.length) return { hidden: STDIN_UNKNOWN };
  const name = programName(from.words[0]);
  const args = from.words.slice(1);
  if (args.some(hiddenText)) return { hidden: STDIN_HIDDEN };
  if (['echo', 'write-output', 'write-host'].includes(name)) {
    const words = args.filter((word) => !/^-[neE]+$/.test(word));
    return words.some((word) => word.includes('\\')) ? { hidden: STDIN_HIDDEN } : { text: words.join(' ') };
  }
  if (name === 'printf') {
    const [format = '', ...rest] = args;
    if (format === '%s' || format === '%s\\n') return { text: rest.map((word) => word + (format === '%s' ? '' : '\n')).join('') };
    if (/^-/.test(format) || /[%\\]/.test(format.replace(/\\n/g, ''))) return { hidden: STDIN_HIDDEN };
    return { text: format.replace(/\\n/g, '\n') };
  }
  if (['cat', 'type', 'get-content'].includes(name) && args.every((word) => word === '-')) return ghStdin(from);
  return { hidden: STDIN_UNKNOWN };
}

function inspectScript(text, mode, state, depth, report) {
  const parsed = parse(text, mode);
  if (!parsed.ok) return report(UNPARSED);
  for (const reason of scriptProblems(text, mode)) report(reason);
  for (const command of parsed.commands) inspect(command, state, depth, report, mode);
  return undefined;
}

/** git 會跑的 hook 名稱：.githooks 裡有這些檔時，要有執行權限，git 才不會靜靜跳過。 */
const HOOK_NAMES = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-merge-commit', 'pre-push', 'pre-rebase', 'pre-applypatch', 'applypatch-msg'];

/** 訊息裡的路徑：家目錄寫成 ~，畫面上不印出使用者名稱。Windows 的 git 用 / 分隔、不分大小寫。 */
function shownPath(path) {
  const home = homedir().replace(/\\/g, '/');
  const target = path.replace(/\\/g, '/');
  const inside = process.platform === 'win32' ? target.toLowerCase().startsWith(home.toLowerCase()) : target.startsWith(home);
  return home && inside && (target.length === home.length || target[home.length] === '/') ? `~${target.slice(home.length)}` : path;
}

/**
 * 這個資料夾所在的 repo 若用 .githooks 的檢查，core.hooksPath 要指向它、hook 要能執行；不是 repo、不用這套檢查的 repo 不管。
 * 資料夾不存在時不管（呼叫端也會查別的可能位置）；git 找不到、逾時或其他錯誤時擋下，不當成「不用檢查」。
 * 擋下的訊息寫出是哪個 repo：一段指令走過好幾個資料夾時，才知道要設好哪一個。
 */
export function checkRepoHooks(dir) {
  // git 的訊息可能被翻譯：固定用英文，才分得出「不是 repo」。
  const env = { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' };
  const run = (args) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, encoding: 'utf8', env }).trim();
  if (!existsSync(dir)) return undefined;
  let top;
  try {
    top = run(['-C', dir, 'rev-parse', '--show-toplevel']);
  } catch (error) {
    const stderr = String(error.stderr ?? '');
    if (/not a git repository/i.test(stderr)) return undefined;
    // 在 .git 資料夾裡面，或 bare repo：沒有工作樹，git commit 也做不了。
    if (/must be run in a work tree/i.test(stderr)) return undefined;
    const reason = error.code === 'ENOENT' ? 'hook 的環境找不到 git' : error.signal ? 'git 沒有在時間內回應' : (stderr || String(error.message)).trim().split('\n')[0].replace(/'[^']*'|(?:[A-Za-z]:)?[\\/]\S+/g, '…');
    return `查不了 ${shownPath(dir)} 的 core.hooksPath（${reason}），提交前的檢查不確定會跑。確認 git 能用之後再做一次`;
  }
  if (!existsSync(join(top, '.githooks', 'pre-commit'))) return undefined;
  let value = '';
  try { value = run(['-C', top, 'config', '--get', 'core.hooksPath']); } catch { value = ''; }
  if (!value || resolve(top, value) !== resolve(top, '.githooks')) {
    return `${shownPath(top)} 這個 repo 的 core.hooksPath 是「${value || '沒有設定'}」，提交前的檢查不會跑。先跑 git config core.hooksPath .githooks 再做一次`;
  }
  // Windows 的 git 不看執行權限；其他系統上沒有執行權限的 hook 會被 git 跳過，只留一行提示。
  if (process.platform === 'win32') return undefined;
  const stuck = HOOK_NAMES.filter((name) => {
    const path = join(top, '.githooks', name);
    return existsSync(path) && !(statSync(path).mode & 0o100);
  });
  if (stuck.length) return `${shownPath(top)} 這個 repo 的 ${stuck.map((name) => `.githooks/${name}`).join('、')} 沒有執行權限，git 會跳過它，提交前的檢查不會跑。先跑 chmod +x 加上執行權限再做一次`;
  return undefined;
}

/**
 * 檢查一段指令，回傳擋下的原因（沒有就是空陣列）。
 * @param {string} command
 * @param {{ mode?: 'bash' | 'pwsh', cwd?: string, repoCheck?: (dir: string) => string | undefined, words?: (dir?: string) => object }} options
 *   words 回傳 leak-scan.mjs 的 loadWords 結果，gh 要送文字時才找清單；dir 是 gh 執行的資料夾（不知道時 undefined）
 */
export function findProblems(command, { mode = 'bash', cwd = process.cwd(), repoCheck = checkRepoHooks, words = (dir) => loadWords({ root: repoTop(dir ?? cwd) ?? (process.env.CLAUDE_PROJECT_DIR || cwd) }) } = {}) {
  const problems = [];
  const report = (reason) => { if (!problems.includes(reason)) problems.push(reason); };
  // 清單照 gh 執行的資料夾所在的 repo 找（Claude Code 開在 repo 的上一層時，專案資料夾裡沒有清單）；同一個資料夾只找一次。
  const loaded = new Map();
  const state = {
    cwd, visited: [cwd], checked: new Map(), gitDirEnv: false, repoCheck,
    words: (dir) => { const key = dir ?? ''; if (!loaded.has(key)) loaded.set(key, words(dir)); return loaded.get(key); },
    changes: [], reads: [],
  };
  inspectScript(command, mode, state, 0, report);
  // gh 要送出的檔：同一段指令裡有別的指令可能改到它（前後都算：迴圈、背景執行分不出先後），hook 讀到的不一定是送出的內容。
  for (const read of state.reads) {
    const other = state.changes.find((entry) => entry.writes && entry.command !== read.command);
    if (other) report(selfFix(`gh 要送出的檔 ${read.name}，同一段指令裡的 ${other.program || '重導向'} 可能改過它，hook 在執行前讀到的不一定是送出的內容，沒辦法做外流檢查：先把檔寫好，再用另一個指令送出`));
  }
  return problems;
}

/**
 * 檢查一個已經拆好、shell 展開過的 git、gh、curl 或 wget 指令（argv[0] 是程式名稱），回傳擋下的原因。給 Gemini 雲端的外層腳本用（tools/cloud-guard/）：
 * 那裡收到的字就是真的會送出的，所以 $、% 照字面看，不當成看不到內容。私人字詞清單的規則（word-list-rules.mjs）不在這裡：那些看的是整段 shell。
 * @param {string[]} argv
 * @param {{ cwd?: string, stdin?: string, repoCheck?: (dir: string) => string | undefined, words?: (dir?: string) => object }} options stdin 是 gh 會從標準輸入讀到的文字
 */
export function findArgvProblems(argv, { cwd = process.cwd(), stdin, repoCheck = checkRepoHooks, words = (dir) => loadWords({ root: repoTop(dir ?? cwd) ?? cwd }) } = {}) {
  const problems = [];
  const report = (reason) => { if (!problems.includes(reason)) problems.push(reason); };
  const state = {
    literal: true, cwd, visited: [], checked: new Map(), gitDirEnv: false, repoCheck, words,
    command: { words: argv, assigns: [], redirects: [], stdin, stdinLive: false },
  };
  const program = programName(argv[0]);
  if (program === 'git') inspectGit(argv, state, report);
  else if (program === 'gh') inspectGh(argv, state, report);
  else inspectHttp(program, argv.slice(1), report);
  return problems;
}

/**
 * hook 收到的輸入（JSON 文字）要回的訊息：放行回傳空字串，擋下回傳給 Claude 的說明。進入點是 block-dangerous-git.mjs。
 * @param {string} raw
 */
export function hookMessage(raw) {
  let input;
  try { input = JSON.parse(raw); } catch { return '已擋下：讀不懂 hook 收到的輸入，安全檢查不放行（.claude/hooks/block-dangerous-git.mjs）。'; }
  const command = input?.tool_input?.command;
  if (typeof command !== 'string') return '已擋下：hook 收到的輸入沒有指令文字，安全檢查不放行（.claude/hooks/block-dangerous-git.mjs）。';
  const mode = /powershell/i.test(input.tool_name ?? '') ? 'pwsh' : 'bash';
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  return problemsMessage(findProblems(command, { mode, cwd }));
}

/**
 * findProblems 的結果寫成給 AI 看的說明：放行回傳空字串。
 * @param {string[]} problems
 */
function problemsMessage(problems) {
  if (!problems.length) return '';
  const hooksPath = problems.filter((problem) => SELF_FIX.has(problem));
  const rules = problems.filter((problem) => !hooksPath.includes(problem));
  const lines = rules.map((reason) => `已擋下：${reason}（AGENTS.md「底線」）。`);
  if (rules.length) lines.push('真的需要的話，請使用者自己在終端機執行。');
  lines.push(...new Set(rules.map((reason) => HINTS.get(reason)).filter(Boolean)));
  lines.push(...hooksPath.map((reason) => `已擋下：${reason}。`));
  return lines.join('\n');
}
