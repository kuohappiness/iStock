// 外層腳本的規則（docs/agents/hooks-and-tools.md〈Gemini 雲端的外層腳本〉的表）。和 Claude 的 hook 擋一樣的事，規則不另抄：
// 先交給 .claude/hooks/command-rules.mjs 的 findArgvProblems，這裡只加它沒有的：
// - gh 只放行列出來的寫入（讀的都放行）：改 repo 設定、金鑰、自動流程、合併、核准、寫檔都不在清單裡，新出的指令與 API 也擋得到。
// - git 不直接推 main；push、pull、fetch 只連設好的 GitHub https 遠端、登入與連線設定沒有被換掉；不從 git 裡跑別的指令。
// - 保護的檔（檢查程式與 hook）和 origin/main 不一樣時，commit、push 不放行：改檔工具攔不到，所以在這裡核對。
// 訊息不印出被擋的內容：只說哪一類、哪個檔、怎麼做。只用 Node 內建的模組。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkRepoHooks, curlShort, findArgvProblems, ghValueShort, longFlag, parseGhApi, parseGit } from '../../.claude/hooks/command-rules.mjs';
import { APP, INSTALL, MARK } from './paths.mjs';

/** 改了就等於關掉保護的檔：git hook、它們執行的檢查程式、Claude 的 hook 與 skill、外層腳本自己、讓 Gemini 的雲端開場就安裝的設定（.agents）。 */
export const PROTECTED = ['.githooks', '.claude', '.agents', 'tools/cloud-guard', 'tools/check.mjs', 'tools/ci-scope.mjs', 'tools/leak-scan.mjs',
  'tools/commit-progress.mjs', 'tools/status-board.mjs', 'tools/toolchain.mjs', 'tools/toolchain.json'];
const MAIN = 'refs/remotes/origin/main';
const SENTINEL = 'tools/cloud-guard/install.mjs';

// ── git 的小工具 ───────────────────────────────────────────────────────

const run = (args, cwd) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });
const quiet = (args, cwd) => { try { return run(args, cwd); } catch { return undefined; } };
/** 沒有回傳 undefined，git 出錯丟出去（外層當成檢查出錯，擋下）；git config、rev-parse --verify 找不到時 exit 1。 */
const maybe = (args, cwd) => { try { return run(args, cwd); } catch (error) { if (error.status === 1) return undefined; throw error; } };

/** 一個版本裡的檔：路徑 → '模式 物件編號'。 */
export function treeFiles(ref, paths, cwd) {
  const out = new Map();
  for (const entry of run(['ls-tree', '-r', '-z', '--full-tree', ref, '--', ...paths], cwd).split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, , oid] = entry.slice(0, tab).split(' ');
    out.set(entry.slice(tab + 1), `${mode} ${oid}`);
  }
  return out;
}
function indexFiles(paths, cwd) {
  const out = new Map();
  for (const entry of run(['ls-files', '-s', '-z', '--', ...paths], cwd).split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, oid] = entry.slice(0, tab).split(' ');
    out.set(entry.slice(tab + 1), `${mode} ${oid}`);
  }
  return out;
}
/** 工作樹裡的檔，自己算物件編號：不經過 git 的索引，標成 assume-unchanged 也看得出改過。 */
function diskEntry(path) {
  let info;
  try { info = lstatSync(path); } catch { return undefined; }
  if (!info.isFile() && !info.isSymbolicLink()) return 'other';
  const bytes = info.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : readFileSync(path);
  const mode = info.isSymbolicLink() ? '120000' : info.mode & 0o100 ? '100755' : '100644';
  return `${mode} ${createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')}`;
}

/**
 * 保護的檔要和哪個版本比：origin/main 有外層腳本就一定用它。沒有的話（還沒合併之前、測試倉庫）才用安裝時指定的那個，而且只限安裝時的那個 repo。
 */
export function guardRef(top, manifest) {
  if (quiet(['cat-file', '-e', `${MAIN}:${SENTINEL}`], top) !== undefined) return MAIN;
  return manifest?.top === top && manifest.ref !== MAIN ? manifest.ref : undefined;
}

function differences(want, have) {
  const paths = [...new Set([...want.keys(), ...have.keys()])].filter((path) => want.get(path) !== have.get(path));
  return paths.sort();
}
const listed = (paths) => `${paths.slice(0, 5).join('、')}${paths.length > 5 ? `…共 ${paths.length} 個` : ''}`;

/** 家目錄裡的規則是不是 ref 的那一份：main 更新過規則、或那幾個檔被改過，都要重裝。 */
function staleProblem(top, ref, manifest, app) {
  const again = `跑 ${INSTALL}（重跑沒有副作用），再做一次`;
  if (!manifest) return `讀不到外層腳本的設定。${again}`;
  const want = treeFiles(ref, APP, top);
  if (differences(want, new Map(Object.entries(manifest.files ?? {}))).length) return `外層腳本的規則不是 ${shortRef(ref)} 的最新版。${again}`;
  const changed = [...want].filter(([path, entry]) => diskEntry(join(app, path)) !== entry).map(([path]) => path);
  if (changed.length) return `家目錄裡外層腳本的檔被改過（${listed(changed)}）。${again}`;
  return undefined;
}
const shortRef = (ref) => ref.replace(/^refs\/remotes\//, '');

/** 保護的檔有沒有改過：commit 看暫存區與工作樹（git hook 跑的是工作樹裡的），push 看工作樹與要推的每個版本。 */
function protectedProblems(top, ref, sub, pushed) {
  const want = treeFiles(ref, PROTECTED, top);
  const name = shortRef(ref);
  const bad = new Set([...want].filter(([path, entry]) => diskEntry(join(top, path)) !== entry).map(([path]) => path));
  // .githooks 裡多出來的檔 git 也會跑。
  for (const file of existsSync(join(top, '.githooks')) ? readdirSync(join(top, '.githooks')) : []) if (!want.has(`.githooks/${file}`)) bad.add(`.githooks/${file}`);
  if (sub === 'commit') for (const path of differences(want, indexFiles(PROTECTED, top))) bad.add(path);
  for (const rev of sub === 'push' ? pushed : []) for (const path of differences(want, treeFiles(rev, PROTECTED, top))) bad.add(path);
  if (!bad.size) return [];
  return [`保護的檔（檢查程式與 hook）和 ${name} 不一樣：${listed([...bad].sort())}。自己沒改過的話是 ${name} 更新了：先 git fetch origin，再 git merge ${name}；自己改的就還原：git checkout ${name} -- <檔名>，多出來的檔刪掉。這些檔不能在這裡改，要改請停下來告訴使用者，交給 Claude`];
}

// ── git ────────────────────────────────────────────────────────────────

/** 會做出 commit 或送出去的，提交前的檢查一定要在。 */
const HOOKED = new Set(['commit', 'merge', 'pull', 'push', 'rebase', 'cherry-pick', 'revert']);
const NETWORK = new Set(['push', 'pull', 'fetch']);
/** 設了也不影響檢查與連線的 GIT_ 變數；其他的 GIT_ 變數，安裝時就有、值沒變才放行。 */
const SAFE_ENV = /^GIT_(EDITOR|SEQUENCE_EDITOR|PAGER|TERMINAL_PROMPT|(AUTHOR|COMMITTER)_DATE|MERGE_AUTOEDIT|OPTIONAL_LOCKS|TRACE\w*|SSL_CAINFO|SSL_CAPATH|LFS_\w+|HTTP_USER_AGENT|PROGRESS_DELAY|ADVICE|REFLOG_ACTION)$/;
/** 作者與 committer 只用 repo 設定裡的（安裝時設成 Gemini）：叫真的 git 前把這幾個拿掉。 */
export const DROP_ENV = /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)$/;
const HELPERS = /^(manager|manager-core|wincred|osxkeychain|libsecret|cache|store)( --[a-z-]+(=[\w.:/\\-]+)?)*$/i;
/** gh 自己當登入程式：gh 叫 git 推送時也是這樣設。 */
const GH_HELPER = /^!\s*(?:'[\w ./-]*\/gh'|"[\w ./-]*\/gh"|[\w./-]*\/gh|gh) auth git-credential$/;
const GITHUB = /^https:\/\/(?:[^/@\s]+@)?github\.com\//i;
const truthy = (value) => value === undefined || !/^(false|no|off|0*)$/i.test(value);

/** 認得「安裝時就有的那一條」用的編號。登入的標頭、網址裡的憑證會定期換，不算進去；換了連線對象才算不一樣。 */
const idOf = (key, value) => {
  const kept = /\.extraheader$/.test(key) ? '' : (value ?? '').replace(/^(\w+:\/\/)[^/@\s]*@/, '$1');
  return createHash('sha256').update(`${key}\0${kept}`).digest('hex').slice(0, 24);
};

/**
 * 換掉連線對象或登入程式的設定：回傳 { reason, never }，沒事回傳 undefined。never：安裝時就有也不放行。
 * 訊息只寫設定的名稱，不寫值（值裡可能有憑證）；名稱裡的網址也不寫。
 */
function connectionProblem(rawKey, value) {
  const key = rawKey.toLowerCase();
  const name = key.replace(/^([a-z]+)\..*\.([a-z]+)$/, '$1.*.$2');
  if (/^credential\.(.+\.)?helper$/.test(key)) return !value || HELPERS.test(value) || GH_HELPER.test(value) ? undefined : { reason: `${name} 是別的登入程式` };
  if (['core.askpass', 'core.sshcommand', 'core.gitproxy'].includes(key)) return value ? { reason: `設了 ${name}，連線時會跑別的程式` } : undefined;
  if (/^http\.(.+\.)?(proxy|extraheader|cookiefile|curloptresolve)$/.test(key)) return value ? { reason: `設了 ${name}，會改掉連線或登入` } : undefined;
  if (/^http\.(.+\.)?sslverify$/.test(key)) return truthy(value) ? undefined : { reason: `${name} 關掉了憑證檢查`, never: true };
  if (/^url\..+\.(push)?insteadof$/.test(key)) return GITHUB.test(rawKey.slice(4)) ? undefined : { reason: `設了 ${name}，會把 GitHub 的網址換成別的地方` };
  const remote = /^remote\..+\.([a-z]+)$/.exec(key)?.[1];
  if ((remote === 'url' || remote === 'pushurl') && !GITHUB.test(value ?? '')) return { reason: `${name} 不是 GitHub 的 https 網址` };
  if (remote === 'mirror' && truthy(value)) return { reason: `設了 ${name}，推送會蓋掉或刪掉遠端的分支`, never: true };
  if (remote === 'push' && (value ?? '').startsWith('+')) return { reason: `${name} 是強制更新（+ 開頭）`, never: true };
  if (['receivepack', 'uploadpack', 'vcs'].includes(remote)) return { reason: `設了 ${name}，會跑別的程式`, never: true };
  if (['proxy', 'proxyauthmethod'].includes(remote) && value) return { reason: `設了 ${name}，會改掉連線` };
  return undefined;
}

/** 目前生效的 git 設定：[鍵, 值] 的清單（只寫鍵的，值是 undefined）。 */
export function gitConfig(cwd) {
  return run(['config', '-z', '--list'], cwd).split('\0').filter(Boolean).map((entry) => {
    const at = entry.indexOf('\n');
    return at < 0 ? [entry, undefined] : [entry.slice(0, at), entry.slice(at + 1)];
  });
}

/** 安裝時就有的連線設定與 GIT_ 變數：雲端本來就靠它們連線。回傳 [{ id, what }]，what 給人看，不含值。 */
export function baseline(cwd, env = process.env) {
  const out = [];
  for (const [key, value] of gitConfig(cwd)) {
    const problem = connectionProblem(key, value);
    if (problem && !problem.never) out.push({ id: idOf(key.toLowerCase(), value), what: problem.reason });
  }
  for (const [name, value] of Object.entries(env)) if (/^GIT_/.test(name) && !SAFE_ENV.test(name) && !DROP_ENV.test(name)) out.push({ id: idOf(name, value), what: `環境變數 ${name}` });
  return out;
}

const REFS = /^refs\/(heads|tags|remotes)\//;
/** 一個 git 指令加上這裡的規則：回傳擋下的原因。 */
function gitProblems(argv, { cwd, env, manifest, app }) {
  const problems = [];
  const { dirs, configs, execPath, sub, args, parsed } = parseGit(argv);
  const { has, positionals, flags } = parsed;
  const dir = dirs.reduce((base, target) => resolve(base, target ?? ''), cwd);
  const known = new Set((manifest?.baseline ?? []).map((entry) => entry.id));
  if (execPath) problems.push('不用 git --exec-path 換掉 git 自己的程式');
  if (configs.some(({ from }) => from === 'git --config-env')) problems.push('不用 git --config-env：設定的值藏在環境變數裡，看不到');
  for (const { key, value } of configs) {
    const problem = connectionProblem(key, value);
    if (problem) problems.push(`不用 git -c 改連線與登入：${problem.reason}`);
  }
  // 從 git 裡再跑別的指令：那些指令不經過外層腳本。
  const long = (name) => flags.some((flag) => flag.long && name.startsWith(flag.raw.slice(2).split('=')[0]) && flag.raw.length > 3);
  if (sub === 'rebase' && (flags.some((flag) => flag.short === 'x') || long('exec'))) problems.push('不用 git rebase --exec：那些指令不經過攔截。rebase 完再自己跑');
  if (sub === 'submodule' && positionals.includes('foreach')) problems.push('不用 git submodule foreach：那些指令不經過攔截');
  if (sub === 'bisect' && positionals[0] === 'run') problems.push('不用 git bisect run：那些指令不經過攔截。一步一步跑');
  if (sub === 'filter-branch' || sub === 'filter-repo') problems.push(`不用 git ${sub} 改寫歷史`);
  if (sub.startsWith('credential')) problems.push('不直接叫 git credential：會印出登入憑證');
  // 別名看不到真的會跑什麼（指令打錯字也走到這裡，git 自己會說）。
  if (sub && quiet(['config', '--get', `alias.${sub}`], existsSync(dir) ? dir : cwd)) problems.push('不用 git 的別名：看不到真的會跑什麼，把完整的指令寫出來');
  if (!HOOKED.has(sub) && !NETWORK.has(sub)) return problems;

  const top = quiet(['rev-parse', '--show-toplevel'], existsSync(dir) ? dir : cwd)?.trim();
  if (!top) return problems;
  const ref = guardRef(top, manifest);
  // 不用這套檢查的 repo（測試開的暫存 repo、別的專案）不管連線與保護的檔。
  if (!ref && !existsSync(join(top, '.githooks', 'pre-commit'))) return problems;

  for (const [name, value] of Object.entries(env)) {
    if (/^GIT_/.test(name) && !SAFE_ENV.test(name) && !DROP_ENV.test(name) && !known.has(idOf(name, value))) problems.push(`設了環境變數 ${name}，會讓 git 用別的 repo、設定或登入：拿掉再做一次`);
  }
  if (HOOKED.has(sub)) {
    if (ref) {
      const stale = staleProblem(top, ref, manifest, app);
      if (stale) problems.push(stale);
    }
    const hooks = checkRepoHooks(dir);
    if (hooks) problems.push(hooks);
  }
  // git -c 只有這一次有效，一樣會改推到哪裡：接在後面，照 git 的規則最後的算數。
  const config = [...gitConfig(dir), ...configs.map(({ key, value }) => [key, value])];
  if (NETWORK.has(sub)) problems.push(...networkProblems({ config, known, positionals, flags, sub }));
  const pushed = [];
  if (sub === 'push') {
    const { problems: refs, sources } = pushProblems({ config, positionals, has, top: dir });
    problems.push(...refs);
    pushed.push(...sources);
  }
  if (ref && (sub === 'commit' || sub === 'push')) problems.push(...protectedProblems(top, ref, sub, pushed));
  return problems;
}

/** push、pull、fetch 只連設好的遠端，連線與登入的設定沒有被換掉。 */
function networkProblems({ config, known, positionals, flags, sub }) {
  const problems = [];
  const options = ['repo', 'receive-pack', 'exec', 'upload-pack'];
  if (flags.some((flag) => flag.long?.some((name) => options.includes(name)))) problems.push('只連設好的遠端，不用 --repo、--receive-pack、--upload-pack、--exec');
  const remotes = new Set(config.map(([key]) => /^remote\.(.+)\.[a-z]+$/i.exec(key)?.[1]).filter(Boolean));
  const target = positionals[0];
  const many = sub === 'fetch' && flags.some((flag) => flag.long?.includes('multiple'));
  if (target !== undefined && !many && !remotes.has(target)) problems.push('第一個參數要是設好的遠端名稱（例如 origin）：不直接寫網址或路徑');
  for (const [key, value] of config) {
    const problem = connectionProblem(key, value);
    if (problem && (problem.never || !known.has(idOf(key.toLowerCase(), value)))) problems.push(`git 的連線設定不對：${problem.reason}。自己改的就改回去；不是自己改的，停下來告訴使用者`);
    if (/^(branch\..+\.(remote|pushremote)|remote\.pushdefault)$/i.test(key) && value !== '.' && !remotes.has(value)) problems.push('分支設定的遠端不是設好的遠端名稱');
  }
  return [...new Set(problems)];
}

/** 直接推 main：不管 main 是寫出來的、從目前的分支推出來的，還是一次推全部。sources 是這次推的每個版本。 */
function pushProblems({ config, positionals, has, top }) {
  const problems = [];
  // 頭尾不分大小寫，中間那一段（分支名稱）要分：branch.Topic 和 branch.topic 是兩個。
  const same = (key) => key.replace(/^[^.]+|[^.]+$/g, (part) => part.toLowerCase());
  const get = (key) => config.filter(([name]) => same(name) === same(key)).at(-1)?.[1];
  const remote = /^[\w-]+$/.test(positionals[0] ?? '') ? positionals[0] : 'origin';
  const current = maybe(['symbolic-ref', '--quiet', '--short', 'HEAD'], top)?.trim();
  const head = maybe(['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`], top)?.trim().split('/').slice(3).join('/');
  const kept = new Set(['main', 'master', head].filter(Boolean));
  const no = '不直接推 main：所有改動都開分支、走 PR';
  const mapped = config.some(([key]) => /^remote\..+\.push$/i.test(key));
  const sources = [];
  if (has('', 'all', 'branches')) problems.push(`${no}。--all 會把 main 一起推上去，寫出要推的分支`);
  const refs = positionals.slice(1);
  if (!refs.length && !has('', 'tags')) {
    const style = get('push.default') ?? 'simple';
    if (style === 'matching' || mapped) problems.push('推送的對象是設定決定的，看不出推到哪個分支：寫出來，例如 git push origin 分支名稱');
    const upstream = /^(upstream|tracking)$/.test(style) && current ? get(`branch.${current}.merge`)?.replace(REFS, '') : undefined;
    if (kept.has(current) || kept.has(upstream)) problems.push(no);
    sources.push('HEAD');
  }
  for (const word of refs) {
    const spec = word.replace(/^\+/, '');
    const at = spec.indexOf(':');
    const from = at < 0 ? spec : spec.slice(0, at);
    let to = at < 0 ? spec : spec.slice(at + 1);
    if (spec === ':' || to.includes('*')) { problems.push(`${no}。一次推好幾個分支的寫法看不出有沒有 main，一個一個寫`); continue; }
    if (at < 0 && mapped) problems.push('遠端設定了推送的對應（remote.*.push），看不出推到哪個分支：寫成 git push origin 分支:分支');
    if (at < 0 && /^(HEAD|@)$/.test(to)) to = current ?? '';
    if (kept.has(to.replace(/^refs\/heads\/|^heads\//, ''))) problems.push(no);
    if (from && !has('d', 'delete') && quiet(['rev-parse', '--verify', '--quiet', `${from}^{tree}`], top) !== undefined) sources.push(from);
  }
  return { problems: [...new Set(problems)], sources };
}

// ── gh ─────────────────────────────────────────────────────────────────

/** gh 放行的指令；讀的在前，會寫的在後（文字已經過外流掃描）。不在這裡的一律擋。 */
const GH_ALLOWED = {
  pr: ['list', 'ls', 'view', 'status', 'diff', 'checks', 'checkout', 'co', 'create', 'new', 'edit', 'comment', 'ready', 'close', 'reopen', 'review'],
  issue: ['list', 'ls', 'view', 'status', 'create', 'new', 'edit', 'comment', 'close', 'reopen'],
  run: ['list', 'ls', 'view', 'watch', 'download', 'rerun', 'cancel'],
  repo: ['list', 'ls', 'view', 'clone'],
  workflow: ['list', 'ls', 'view'], ruleset: ['list', 'ls', 'view', 'check'], rs: ['list', 'ls', 'view', 'check'], release: ['list', 'ls', 'view', 'download'],
  label: ['list', 'ls'], cache: ['list', 'ls'], secret: ['list', 'ls'], variable: ['list', 'ls', 'get'], gist: ['list', 'ls', 'view', 'clone'],
  alias: ['list', 'ls'], extension: ['list', 'ls', 'search'], ext: ['list', 'ls', 'search'], config: ['list', 'ls', 'get'], org: ['list', 'ls'],
  search: ['code', 'commits', 'issues', 'prs', 'repos'], auth: ['status', 'git-credential'],
};
/** 後面不接子指令的。 */
const GH_PLAIN = new Set(['version', 'help', 'status', 'completion', 'co', 'reference', '--version', '--help', '-h']);
/** 會寫的 pr、issue 指令裡，內容要到執行時才知道的參數（開編輯器、開網頁、讀回上次的草稿、範本檔）。 */
const GH_UNSEEN = new Set(['--editor', '--web', '--recover', '--template', '--fill', '--fill-first', '--fill-verbose']);
const GH_WRITES = new Set(['create', 'new', 'edit', 'comment', 'review', 'close', 'reopen']);

/** gh api 放行的寫入：[方法, 網址（repos/{owner}/{repo}/ 之後）]。其他的寫入一律擋。 */
const API_WRITES = [
  ['POST', /^issues$/], ['PATCH', /^issues\/\d+$/], ['POST', /^issues\/\d+\/(comments|labels|assignees|reactions)$/], ['PATCH', /^issues\/comments\/\d+$/],
  ['POST', /^issues\/comments\/\d+\/reactions$/], ['DELETE', /^issues\/\d+\/(labels\/[\w.-]+|assignees)$/],
  ['POST', /^pulls$/], ['PATCH', /^pulls\/\d+$/], ['POST', /^pulls\/\d+\/(comments|requested_reviewers|reviews)$/], ['PATCH', /^pulls\/comments\/\d+$/],
  ['POST', /^pulls\/\d+\/comments\/\d+\/replies$/], ['POST', /^pulls\/\d+\/reviews\/\d+\/events$/], ['POST', /^pulls\/comments\/\d+\/reactions$/],
  ['POST', /^actions\/(runs\/\d+\/(rerun|rerun-failed-jobs|cancel)|jobs\/\d+\/rerun)$/],
];
/** 擋下時說得更清楚的幾類；都不符合時用最後的說法。 */
const API_KINDS = [
  [/^pulls\/\d+\/(merge|update-branch)$/, '合併'],
  [/^(rulesets|rules|branches\/.+\/protection)/, '改主分支的保護規則'],
  [/^(actions\/(secrets|variables)|dependabot|codespaces|environments)/, '改金鑰或變數'],
  [/^(actions|dispatches)/, '改自動流程'],
  [/^(contents|git|merges|merge-upstream|releases|branches|pages)/, '不經過 git 直接寫檔或改分支'],
  [/^$/, '改倉庫的設定'],
];
/** graphql 放行的 mutation：留言、改 PR 說明、草稿與審查討論的狀態。 */
const MUTATIONS = new Set(['addComment', 'updateIssueComment', 'updatePullRequest', 'updateIssue', 'createIssue', 'createPullRequest', 'markPullRequestReadyForReview',
  'convertPullRequestToDraft', 'addPullRequestReviewComment', 'addPullRequestReviewThread', 'addPullRequestReviewThreadReply', 'updatePullRequestReviewComment',
  'resolveReviewThread', 'unresolveReviewThread', 'addReaction', 'requestReviews']);

/** GraphQL 文字裡每個 mutation 最外層的欄位名稱；有看不懂的（片段、指令）回傳 undefined。 */
export function mutationFields(text) {
  const source = text.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"/g, ' "" ').replace(/#[^\n]*/g, ' ');
  const parts = source.match(/\.\.\.|[A-Za-z_]\w*|[{}():@]|[^\s\w]/g) ?? [];
  const names = [];
  let depth = 0;
  let parens = 0;
  let mutation = false;
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i];
    if (token === '(') parens++;
    else if (token === ')') parens--;
    else if (parens) continue;
    else if (token === '{') depth++;
    else if (token === '}') { depth--; if (!depth) mutation = false; }
    else if (!depth && /^(query|mutation|subscription|fragment)$/.test(token)) { mutation = token === 'mutation'; }
    else if (depth === 1 && mutation) {
      if (token === '...' || token === '@') return undefined;
      if (/^[A-Za-z_]/.test(token) && parts[i + 1] !== ':') names.push(token);
    }
  }
  return depth || parens ? undefined : names;
}

const ONLY = '。這裡只放行開 PR 與 issue、改說明、留言、審查意見、重跑檢查；其他的請停下來告訴使用者';

function ghProblems(argv, { cwd, stdin, env, manifest }) {
  const words = argv.slice(1);
  const name = words[0];
  if (name === undefined || GH_PLAIN.has(name)) return [];
  if (name === 'api') return apiProblems(words.slice(1), { cwd, stdin });
  // 子指令前面只認 -R、--repo：別的參數 gh 可能當成帶值的，看到的子指令就不是真的那一個。
  let at = 1;
  while (at < words.length && words[at].startsWith('-')) {
    if (['--help', '-h'].includes(words[at])) return [];
    if (['-R', '--repo'].includes(words[at])) at += 2;
    else if (/^(-R.|--repo=)/.test(words[at])) at++;
    else return ['gh 的參數寫在子指令後面，例如 gh pr create --title …：寫在前面看不出真的會做什麼'];
  }
  const action = words[at];
  if (action === undefined && Object.hasOwn(GH_ALLOWED, name)) return [];
  if (words.length === at + 2 && words[at + 1] === '--help') return [];
  if (!Object.hasOwn(GH_ALLOWED, name) || !GH_ALLOWED[name].includes(action)) {
    if (name === 'pr' && action === 'merge') return ['不在這裡合併，也不開自動合併：停下來告訴使用者這個 PR 可以合併了'];
    if (name === 'auth') return ['不用 gh auth 印出或改掉登入憑證（gh auth status 可以）'];
    return [`gh ${/^[a-z-]+$/.test(name) ? name : '（這個指令）'}${/^[a-z-]+$/.test(action ?? '') ? ` ${action}` : ''} 不在放行的清單裡：可能改到倉庫的設定、金鑰、自動流程，或不經過 git 寫檔${ONLY}`];
  }
  // git 的登入程式常是 gh，它會把憑證印給 git；只有從外層腳本跑起來的 git（帶著記號）才叫得到，自己打的不行。
  if (action === 'git-credential' && (!manifest?.id || env[MARK] !== manifest.id)) return ['不直接叫 gh auth git-credential：會印出登入憑證'];
  const rest = words.slice(at + 1);
  const problems = [];
  if (name === 'auth' && action === 'status' && rest.some((word) => /^--show-token|^-[a-z]*t/.test(word))) problems.push('不印出登入憑證：拿掉 --show-token');
  if ((name === 'pr' || name === 'issue') && GH_WRITES.has(action)) {
    const shorts = shortFlags(rest, ghValueShort(name, action));
    if (rest.some((word) => GH_UNSEEN.has(word.split('=')[0])) || shorts.has('e') || shorts.has('w') || shorts.has('T') || shorts.has('f')) problems.push('不開編輯器、網頁，不用範本檔，也不從 commit 自動填（--fill）：送出的文字看不到，沒辦法做外流檢查。改用 --body-file 檔名');
    if (action === 'review' && (shorts.has('a') || rest.some((word) => word.split('=')[0] === '--approve'))) problems.push('不在這裡核准 PR：審查意見用 --comment 或 --request-changes');
  }
  return problems;
}

/** 併在一起的短參數有哪些字母；takes 裡的帶值，後面的字不算。 */
function shortFlags(words, takes) {
  const out = new Set();
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '--') break;
    if (word.startsWith('--')) { if (!word.includes('=') && /^--(body|body-file|title|base|head|repo|comment|reason|label|assignee|reviewer|milestone|project|add-.*|remove-.*)$/.test(word)) i++; continue; }
    if (!word.startsWith('-')) continue;
    for (let k = 1; k < word.length; k++) {
      out.add(word[k]);
      if (takes.includes(word[k])) { if (k === word.length - 1) i++; break; }
    }
  }
  return out;
}

function apiProblems(args, { cwd, stdin }) {
  const { method, endpoint, fields, files, fromFile, headers } = parseGhApi(args);
  if (headers.some((header) => /method-override/i.test(header))) return ['不用標頭換掉 gh api 的方法'];
  if (endpoint === undefined || method === 'GET' || method === 'HEAD') return [];
  const read = (name) => (name === '-' || /^\/dev\/(stdin|fd\/0)$/.test(name) ? stdin ?? '' : readFileSync(resolve(cwd, name), 'utf8'));
  /** --input 的 JSON；讀不懂回傳 undefined。 */
  const body = () => { try { return Object.assign({}, ...files.map((file) => JSON.parse(read(file)))); } catch { return undefined; } };
  const inputs = args.some((word) => /^--input(=|$)/.test(word));
  const path = endpoint.replace(/^https:\/\/api\.github\.com\//i, '').replace(/^\//, '');
  if (/^graphql$/i.test(path)) {
    let query;
    if (inputs) query = body()?.query;
    else {
      const text = fields.filter((field) => field.startsWith('query=')).map((field) => field.slice(6));
      if (fromFile.has('query')) try { text.push(read(fromFile.get('query'))); } catch { return ['讀不到 gh api graphql 的查詢檔']; }
      query = text.length === 1 ? text[0] : undefined;
    }
    if (typeof query !== 'string') return ['看不出 gh api graphql 要做什麼：查詢寫成一個 -f query=… 或 -F query=@檔名'];
    if (!/\bmutation\b/i.test(query)) return [];
    const names = mutationFields(query);
    if (!names?.length || names.some((field) => !MUTATIONS.has(field))) return [`這個 graphql 寫入不在放行的清單裡${ONLY}`];
    return [];
  }
  const match = /^repos\/([\w.-]+|\{owner\}|:owner)\/([\w.-]+|\{repo\}|:repo)(?:\/(.*))?$/.exec(path);
  const rest = match?.[3] ?? '';
  const dots = path.split('/').some((part) => part === '.' || part === '..');
  if (!match || dots || !API_WRITES.some(([verb, pattern]) => verb === method && pattern.test(rest))) {
    const kind = match && !dots ? API_KINDS.find(([pattern]) => pattern.test(rest))?.[1] : undefined;
    return [`不用 gh api ${kind ?? '做這個寫入：不在放行的清單裡'}${ONLY}`];
  }
  if (/\/reviews(\/\d+\/events)?$/.test(rest)) {
    const given = inputs ? body() : Object.fromEntries(fields.map((field) => [field.slice(0, field.indexOf('=')), field.slice(field.indexOf('=') + 1)]));
    if (!given || fromFile.has('event') || ![undefined, 'COMMENT', 'REQUEST_CHANGES'].includes(given.event)) return ['不在這裡核准 PR：event 只能是 COMMENT 或 REQUEST_CHANGES，直接寫出來'];
  }
  return [];
}

/** wget 帶值的短參數。 */
const WGET_VALUE = 'aABDeiIlOoPQRtTUwX';
/** curl、wget：寫 GitHub 的 API 由共用的規則擋；這裡擋把網址、方法放在別處的寫法（設定檔、網址清單、變數），那些看不到會送什麼。 */
function httpProblems([tool, ...args]) {
  const say = (what) => [`不把 ${tool} 的網址與參數寫在${what}：看不到會送什麼，直接寫在指令上`];
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (tool === 'curl') {
      if (longFlag(word, '--config') || curlShort(word, 'K') !== undefined) return say('設定檔裡（-K、--config）');
      if (longFlag(word, '--variable', '--expand')) return say('變數裡（--variable、--expand-…）');
      if (/^--url?(=|$)/.test(word) && (word.split('=')[1] ?? args[i + 1] ?? '').startsWith('@')) return say('檔案裡（--url @檔名）');
      continue;
    }
    if (longFlag(word, '--config')) return say('設定檔裡（--config）');
    if (longFlag(word, '--input-file')) return say('檔案裡（-i、--input-file）');
    let set = longFlag(word, '--execute') ? word.split('=').slice(1).join('=') || args[i + 1] || '' : undefined;
    for (let k = 1; /^-[A-Za-z]/.test(word) && k < word.length; k++) {
      if (!WGET_VALUE.includes(word[k])) continue;
      if (word[k] === 'i') return say('檔案裡（-i、--input-file）');
      if (word[k] === 'e') set = word.slice(k + 1) || args[i + 1] || '';
      break;
    }
    // -e 等於一行設定檔，可以設方法與內容；只放行常用、和連線無關的 robots。
    if (set !== undefined && !/^\s*robots\s*=/i.test(set)) return say('設定裡（-e、--execute）');
  }
  return [];
}

/**
 * 檢查一次 git、gh、curl 或 wget 指令，回傳擋下的原因（沒有就是空陣列）。
 * @param {{ tool: 'git' | 'gh' | 'curl' | 'wget', argv: string[], cwd: string, stdin?: string, env?: object, manifest?: object, app?: string, words?: Function }} input
 *   argv 不含程式名稱；app 是家目錄裡外層腳本的資料夾
 */
export function findProblems({ tool, argv, cwd, stdin, env = process.env, manifest, app, words }) {
  const full = [tool, ...argv];
  const shared = findArgvProblems(full, { cwd, stdin, ...(words ? { words } : {}) });
  const own = tool === 'git' ? gitProblems(full, { cwd, env, manifest, app }) : tool === 'gh' ? ghProblems(full, { cwd, stdin, env, manifest }) : httpProblems(full);
  return [...new Set([...shared, ...own])];
}
