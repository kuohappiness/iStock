// tools/status-board.mjs 的測試（docs/tasks/skeleton.md 第 0 段的 0-4）：狀態行進對的一節、相對連結改成從 roadmap 出發、
// 〈已完成〉的日期第一次產生後沿用；狀態行和 roadmap 對不上時 --check 失敗，pre-commit 與 CI 都擋；現在的 repo 通過。
// 前兩個測試照模板來源（Essence 的 tools/tests/project-starter-growth.test.ts）改寫成 JavaScript。
// 執行：node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main } from '../tools/status-board.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(REPO, 'tools', 'status-board.mjs');
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

/** 暫存的 git repo；put 寫檔，commit 時用固定的日期。 */
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'status-board-'));
  temps.push(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, '.gitconfig-test'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('GIT_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].includes(key)) delete env[key];
  const git = (args, date) => execFileSync('git', ['-c', 'user.name=Claude', '-c', 'user.email=test@users.noreply.github.com', ...args], {
    cwd: root, encoding: 'utf8', env: date ? { ...env, GIT_AUTHOR_DATE: `${date}T12:00:00Z`, GIT_COMMITTER_DATE: `${date}T12:00:00Z` } : env,
  });
  git(['init', '-q', '-b', 'main']);
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const commit = (paths, date) => {
    git(['add', '--', ...paths]);
    git(['commit', '-q', '-m', 'x'], date);
  };
  const tool = (...args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: root, env, encoding: 'utf8' });
  return { root, env, git, put, commit, tool };
}

const ROADMAP = [
  '# 開發現況', '', '開工只讀〈現在在哪裡〉。', '',
  '## 現在在哪裡', '', '| 工作 | 狀態 | 下一步 | 等誰 | 入口 |', '|---|---|---|---|---|', '',
  '## 等觸發點', '', '| 工作 | 觸發點 | 入口 |', '|---|---|---|', '',
  '## 已完成', '', '最新的在最上面，由 `node tools/status-board.mjs` 產生。', '', '| 日期 | 工作 |', '|---|---|', '',
  '## 更早的已完成', '', '手寫的舊列，工具不動。', '',
].join('\n');
const EXPECTED_TOP = [
  '# 開發現況', '', '開工只讀〈現在在哪裡〉。', '',
  '## 現在在哪裡', '', '| 工作 | 狀態 | 下一步 | 等誰 | 入口 |', '|---|---|---|---|---|', '| 登入畫面 | 實作中 | 寫測試 | AI | [入口](tasks/a-login.md) |', '',
  '## 等觸發點', '', '| 工作 | 觸發點 | 入口 |', '|---|---|---|', '| 匯出 | 有人要匯出時 | [入口](tasks/b-export.md) |', '',
  '## 已完成', '', '最新的在最上面，由 `node tools/status-board.mjs` 產生。', '', '| 日期 | 工作 |', '|---|---|',
];
const EXPECTED_BOTTOM = ['', '## 更早的已完成', '', '手寫的舊列，工具不動。', ''];
const SETUP_ROW = '| 2026-01-10 | **初始設定**：三步設定做完（已合併，[入口](tasks/c-setup.md)） |';

test('三種狀態各進對的一節，相對連結改成從 roadmap 出發；〈已完成〉的日期第一次產生後沿用，跨日 commit、淺層 clone 都不變；--check 對不上時失敗', (t) => {
  const { root, put, commit, tool } = repo();
  const errors = t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const roadmap = () => readFileSync(join(root, 'docs/roadmap.md'), 'utf8');
  put('docs/roadmap.md', ROADMAP);
  put('docs/tasks/a-login.md', '# 登入畫面\n\n狀態：實作中｜下一步：寫測試｜等誰：AI\n\n來自：x\n');
  put('docs/tasks/b-export.md', '# 匯出\n\n狀態：等觸發點｜下一步：有人要匯出時｜等誰：—\n');
  put('docs/tasks/c-setup.md', '# 初始設定\n\n狀態：已合併｜完成：三步設定做完｜等誰：—\n');
  put('docs/plans/d-pricing.md', '# 價格方案\n\n狀態：討論中｜下一步：比較三種方案，見 [草稿](d-pricing-draft.md#比較)｜等誰：使用者\n');
  put('docs/tasks/README.md', '# 任務\n\n沒有狀態行也不算。\n');

  assert.equal(main(['--check'], root, '2026-01-10'), 1, '還沒跑工具，--check 要失敗');
  assert.match(String(errors.mock.calls.at(-1)?.arguments[0]), /對不上：跑 node tools\/status-board\.mjs/);
  assert.equal(roadmap(), ROADMAP, '--check 不寫檔');
  assert.equal(main([], root, '2026-01-10'), 0);
  assert.equal(roadmap(), [
    ...EXPECTED_TOP.slice(0, 8), '| 價格方案 | 討論中 | 比較三種方案，見 [草稿](plans/d-pricing-draft.md#比較) | 使用者 | [入口](plans/d-pricing.md) |',
    '| 登入畫面 | 實作中 | 寫測試 | AI | [入口](tasks/a-login.md) |', '',
    ...EXPECTED_TOP.slice(10), SETUP_ROW, ...EXPECTED_BOTTOM,
  ].join('\n'));
  commit(['docs'], '2026-01-10');

  // 跨日結案：1 月 20 日改狀態、重產，1 月 21 日才 commit，1 月 22 日再檢查。
  put('docs/plans/d-pricing.md', '# 價格方案\n\n狀態：已結案 → [D-002](../decisions/D-002.md)｜完成：談成決定，見 [D-002](../decisions/D-002.md)｜等誰：—\n');
  assert.equal(main(['--check'], root, '2026-01-20'), 1, '狀態改了還沒重產，--check 要失敗');
  assert.equal(main([], root, '2026-01-20'), 0);
  const expected = [
    ...EXPECTED_TOP,
    '| 2026-01-20 | **價格方案**：談成決定，見 [D-002](decisions/D-002.md)（已結案 → [D-002](decisions/D-002.md)，[入口](plans/d-pricing.md)） |',
    SETUP_ROW, ...EXPECTED_BOTTOM,
  ].join('\n');
  assert.equal(roadmap(), expected, '舊的一列沿用 1 月 10 日，新結案的用產生那天');
  commit(['docs'], '2026-01-21');
  assert.equal(main(['--check'], root, '2026-01-22'), 0, 'commit 之後、隔天再檢查都通過');
  assert.equal(main([], root, '2026-01-22'), 0);
  assert.equal(roadmap(), expected, '重跑不再改');

  // 淺層 clone（actions/checkout 預設深度 1）也通過，因為日期不從 git 歷史來。
  const shallow = join(root, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', pathToFileURL(root).href, shallow], { stdio: 'ignore' });
  const cloned = spawnSync(process.execPath, [TOOL, '--check'], { cwd: shallow, encoding: 'utf8' });
  assert.equal(cloned.status, 0, cloned.stderr);
  assert.equal(tool('--check').status, 0, '從命令列跑也通過');
});

test('經符號連結的路徑執行也照樣查（--check 對不上時 exit 1）', { skip: process.platform === 'win32' }, () => {
  const { root, env, put } = repo();
  put('docs/roadmap.md', ROADMAP);
  put('docs/tasks/a-login.md', '# 登入畫面\n\n狀態：實作中｜下一步：寫測試｜等誰：AI\n');
  const link = join(root, 'link-to-repo');
  symlinkSync(REPO, link);
  const result = spawnSync(process.execPath, [join(link, 'tools', 'status-board.mjs'), '--check'], { cwd: root, env, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
});

test('狀態行格式不對時報出檔名與原因，不寫檔', () => {
  const { root, put, tool } = repo();
  put('docs/roadmap.md', ROADMAP);
  const cases = [
    ['# 甲\n\n狀態：實作中｜下一步：寫｜等誰：AI｜多一欄\n', /剛好三欄/],
    ['# 甲\n\n狀態：快好了｜下一步：寫｜等誰：AI\n', /狀態值「快好了」不認得/],
    ['# 甲\n\n狀態：進行中｜下一步：寫｜等誰：AI\n', /狀態值「進行中」不認得/],
    ['# 甲\n\n狀態：💡 草案｜下一步：寫｜等誰：AI\n', /狀態值「💡 草案」不認得/],
    ['# 甲\n\n狀態：已合併｜下一步：寫｜等誰：—\n', /結束的第二欄寫「完成：/],
    ['# 甲\n\n狀態：實作中｜下一步：｜等誰：AI\n', /「下一步」不能空/],
    ['# 甲\n\n狀態：等觸發點｜下一步：有人要時｜等誰：AI\n', /等觸發點的「等誰」寫「—」/],
    ['# 甲\n\n狀態：暫停｜下一步：寫｜等誰：AI\n', /狀態值「暫停」不認得/],
    ['# 甲\n\n沒有狀態行\n', /標題下第一個非空行要是狀態行/],
    ['沒有標題\n', /一級標題/],
  ];
  for (const [text, expected] of cases) {
    put('docs/tasks/bad.md', text);
    const result = tool();
    assert.equal(result.status, 1, text);
    assert.match(result.stderr, new RegExp(`docs/tasks/bad\\.md：.*${expected.source}`), text);
  }
  assert.equal(readFileSync(join(root, 'docs/roadmap.md'), 'utf8'), ROADMAP);
  put('docs/roadmap.md', '# 開發現況\n\n## 現在在哪裡\n\n## 已完成\n');
  put('docs/tasks/bad.md', '# 甲\n\n狀態：實作中｜下一步：寫｜等誰：AI\n');
  const missing = tool();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /少了 〈等觸發點〉/);
});

test('pre-commit 與 pre-merge-commit 看暫存區：沒重跑工具、重跑了卻忘了 git add roadmap 都擋；add 之後放行；工作樹裡沒 stage 的草稿不影響', { skip: process.platform === 'win32' }, () => {
  const { root, env, git, put } = repo();
  for (const path of ['tools/status-board.mjs', 'tools/check.mjs', 'tools/ci-scope.mjs', 'tools/leak-scan.mjs', 'tools/commit-progress.mjs', 'tools/cloud-guard/paths.mjs', 'tools/toolchain.mjs', '.githooks/pre-commit', '.githooks/pre-merge-commit']) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(join(REPO, path), join(root, path));
  }
  // 清單是空的也要有（commit 時缺清單就擋）：用工作樹裡的檔，就是使用者電腦上的情況。
  put('.local/private-words.txt', '# 測試用的空清單\n');
  put('docs/roadmap.md', ROADMAP);
  put('docs/tasks/a-login.md', '# 登入畫面\n\n狀態：實作中｜下一步：寫測試｜等誰：AI\n');
  git(['add', '--', 'tools', '.githooks', 'docs']);
  const hook = (name) => spawnSync('sh', [join('.githooks', name)], { cwd: root, encoding: 'utf8', env: { ...env, CLAUDE_CODE_REMOTE: '' } });
  for (const name of ['pre-commit', 'pre-merge-commit']) {
    const blocked = hook(name);
    assert.notEqual(blocked.status, 0, `${name}：沒重跑工具`);
    assert.match(blocked.stderr, /狀態板和入口的狀態行對不上（暫存區）/);
  }
  assert.equal(main([], root, '2026-01-10'), 0);
  for (const name of ['pre-commit', 'pre-merge-commit']) assert.notEqual(hook(name).status, 0, `${name}：重跑了、沒 git add roadmap`);
  git(['add', '--', 'docs/roadmap.md']);
  for (const name of ['pre-commit', 'pre-merge-commit']) assert.equal(hook(name).status, 0, `${name}：${hook(name).stderr}`);
  put('docs/tasks/a-login.md', '# 登入畫面\n\n還在寫的草稿，狀態行還沒寫\n');
  for (const name of ['pre-commit', 'pre-merge-commit']) assert.equal(hook(name).status, 0, `${name}：沒 stage 的草稿不該擋`);
  // 真的 git commit 也走同一條路。
  const commit = spawnSync('git', ['-c', 'user.name=Claude', '-c', 'user.email=test@users.noreply.github.com', '-c', 'core.hooksPath=.githooks', 'commit', '-q', '-m', 'x'], {
    cwd: root, encoding: 'utf8', env: { ...env, CLAUDE_CODE_REMOTE: '' },
  });
  assert.equal(commit.status, 0, commit.stderr);
});

test('CI 與 git hook 的守護：scope、docs、history、pnpm install 都在；action 固定到雜湊；每個 job 都在 gate 的 needs 裡', () => {
  const workflow = readFileSync(join(REPO, '.github', 'workflows', 'check.yml'), 'utf8');
  const jobs = Object.fromEntries(workflow.split(/^jobs:\n/m)[1].split(/^(?= {2}[\w-]+:$)/m).map((block) => [/^ {2}([\w-]+):/.exec(block)?.[1], block]));
  assert.match(jobs.scope, /^ {4}outputs:\n {6}docs_only: \$\{\{ steps\.scope\.outputs\.docs_only \}\}$/m);
  assert.match(jobs.scope, /^ {6}- id: scope\n {8}run: node tools\/ci-scope\.mjs --fetch\n {8}env:\n {10}GITHUB_REF: \$\{\{ github\.ref \}\}\n {10}GITHUB_EVENT_BEFORE: \$\{\{ github\.event\.before \}\}$/m);
  assert.match(jobs.scope, /^ {10}fetch-depth: 0$/m);
  assert.match(jobs.docs, /^ {6}- run: node tools\/check\.mjs$/m);
  assert.match(jobs.docs, /^ {6}- run: node tools\/status-board\.mjs --check$/m);
  assert.match(jobs.docs, /^ {6}- run: node tools\/feature-map-sync\.mjs$/m);
  assert.match(jobs.docs, /^ {6}- run: node tools\/doc-tree\.mjs --check$/m);
  assert.match(jobs.docs, /^ {6}- run: node tools\/tech-debt\.mjs --check$/m);
  assert.match(jobs.docs, /^ {6}- run: node tools\/close-check\.mjs --check$/m);
  assert.match(jobs.check, /^ {6}- run: pnpm install --frozen-lockfile$/m);
  assert.match(jobs.check, /^ {6}- run: node tools\/toolchain\.mjs install node pnpm >> "\$GITHUB_PATH"$/m);
  assert.match(jobs.history, /^ {6}- run: node tools\/leak-scan\.mjs --history$/m);
  assert.match(jobs.history, /^ {10}fetch-depth: 0$/m);
  for (const job of ['check', 'node22']) assert.match(jobs[job], /^ {6}- run: node --test tests\/\*\.test\.mjs$/m, job);
  for (const [, ref] of workflow.matchAll(/^\s*- uses: (\S+)/gm)) assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, ref);
  const needs = /^ {4}needs: \[(.+)\]$/m.exec(jobs.gate)?.[1].split(',').map((name) => name.trim());
  assert.deepEqual(needs, Object.keys(jobs).filter((job) => job !== 'gate'));
  for (const name of ['pre-commit', 'pre-merge-commit']) {
    const text = readFileSync(join(REPO, '.githooks', name), 'utf8');
    assert.match(text, /^node tools\/status-board\.mjs --check --staged \|\| exit 1$/m, name);
    assert.match(text, /^exec node tools\/check\.mjs --staged$/m, name);
  }
});

test('CI 的守護（骨架第 1 段，獨立查核 C2）：產品程式的檢查都在、Windows 的 job 真的跑、純文件分流沒有放寬的設定', () => {
  const workflow = readFileSync(join(REPO, '.github', 'workflows', 'check.yml'), 'utf8');
  const jobs = Object.fromEntries(workflow.split(/^jobs:\n/m)[1].split(/^(?= {2}[\w-]+:$)/m).map((block) => [/^ {2}([\w-]+):/.exec(block)?.[1], block]));
  // 整份：只在 push 跑、只給讀的權限、沒有「失敗也算過」、每個 job 都有時限。
  assert.match(workflow, /^on: \[push\]$/m);
  assert.doesNotMatch(workflow, /pull_request_target|workflow_run/);
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m);
  assert.equal((workflow.match(/^\s*permissions:/gm) ?? []).length, 1);
  assert.doesNotMatch(workflow, /continue-on-error/);
  // 「跳過」也是放寬：只准明列的七個 job 依 scope.outputs.docs_only 跳過，以及 gate 的 if: always()；scope/docs/history 一律不能有 if:。
  const codeJobs = ['check', 'test', 'web', 'node22', 'linux-host', 'windows-test', 'windows'];
  const skipIf = "if: needs.scope.outputs.docs_only != 'true'";
  assert.deepEqual(workflow.match(/^\s*(?:- )?if:.*$/gm)?.map((line) => line.trim()), [...codeJobs.map(() => skipIf), 'if: always()']);
  for (const alwaysJob of ['scope', 'docs', 'history']) assert.doesNotMatch(jobs[alwaysJob], /^\s*(?:- )?if:/m, alwaysJob);
  for (const codeJob of codeJobs) {
    assert.match(jobs[codeJob], /^ {4}needs: \[scope\]$/m, codeJob);
    assert.match(jobs[codeJob], /^ {4}if: needs\.scope\.outputs\.docs_only != 'true'$/m, codeJob);
  }
  for (const [name, block] of Object.entries(jobs)) assert.match(block, /^ {4}timeout-minutes: \d+$/m, name);
  // 每一步寫的指令，照順序；checkout 與快取以外的步驟都算，中間插一步也會被發現。
  const runs = (block) => [...block.matchAll(/^ {6}- (.+)$/gm)].map((m) => m[1]).filter((line) => !/^uses: actions\/(?:checkout|cache)@/.test(line)).map((line) => line.replace(/^run: /, ''));
  const install = ['node tools/toolchain.mjs install node pnpm >> "$GITHUB_PATH"', 'pnpm install --frozen-lockfile'];
  // 指令沒有吞掉失敗的寫法。
  for (const name of codeJobs) assert.doesNotMatch(jobs[name], /\|\||; *true|set \+e/, name);
  // check：型別檢查與 pnpm check。
  assert.match(jobs.check, /^ {6}- run: pnpm typecheck$/m);
  assert.match(jobs.check, /^ {6}- run: pnpm check$/m);
  // 分成好幾台的只有 test、web 與 linux-host，一台紅了別台照樣跑完；matrix 只有寫死的清單，沒有 include、exclude。
  assert.equal((workflow.match(/^\s*strategy:/gm) ?? []).length, 3);
  const matrix = (job) => /^ {4}strategy:\n(?: {6}#.*\n)?( {6}fail-fast: false\n {6}matrix:\n {8}\w+: \[.+\]\n) {4}\S/m.exec(jobs[job])?.[1].split('\n')[2].trim();
  // test：三個時區各跑一次全部的測試。
  assert.equal(matrix('test'), 'tz: [UTC, Asia/Taipei, America/New_York]');
  assert.deepEqual(runs(jobs.test), [...install, 'pnpm test']);
  assert.match(jobs.test, /^ {6}- run: pnpm test\n {8}env:\n {10}TZ: \$\{\{ matrix\.tz \}\}$/m);
  // linux-host：Linux 主機那一份在真的 Docker 上整套跑一次，安裝與更新各一台。
  assert.match(jobs['linux-host'], /^ {4}runs-on: ubuntu-latest$/m);
  assert.deepEqual(runs(jobs['linux-host']), ['node tools/toolchain.mjs install node >> "$GITHUB_PATH"', 'node tools/linux-host-check.mjs ${{ matrix.part }}']);
  assert.equal(matrix('linux-host'), 'part: [install, update]');
  // windows-test、windows：真的在 Windows 上、用 bash（pipefail）；一台跑測試，一台跑檢查、只裝正式套件的乾淨部署、自我檢查與探針。
  for (const name of ['windows-test', 'windows']) {
    assert.match(jobs[name], /^ {4}runs-on: windows-latest$/m, name);
    assert.match(jobs[name], /^ {4}defaults:\n {6}run:\n {8}shell: bash$/m, name);
    assert.equal((jobs[name].match(/^\s+shell: /gm) ?? []).length, 1, `${name}：每一步都用 bash，沒有另外換 shell`);
  }
  assert.deepEqual(runs(jobs['windows-test']), [...install, 'pnpm test']);
  for (const line of [
    /^ {6}- run: node tools\/toolchain\.mjs install node pnpm >> "\$GITHUB_PATH"$/m,
    /^ {6}- run: pnpm install --frozen-lockfile$/m,
    /^ {6}- run: pnpm check$/m,
    /^ {8}run: node apps\/server\/src\/probe\.ts --snapshot$/m,
  ]) assert.match(jobs.windows, line);
  // 乾淨部署的腳本整段逐字比對：中間插一行 exit 0 也會被發現。
  // 部署與伺服器的資料夾在中文加空白的路徑（骨架回顧改善 6，R4-4）。
  const deploy = /^ {6}- name: 乾淨的部署與自我檢查（中文加空白的路徑）\n {8}run: \|\n((?: {10}.*\n)+)/m.exec(jobs.windows)?.[1].split('\n').filter(Boolean).map((line) => line.slice(10));
  assert.deepEqual(deploy, [
    'deploy="$RUNNER_TEMP/部署 測試/istock-deploy"',
    'mkdir -p "$deploy"',
    '# Git Bash 的 tar 把 D:\\a\\… 這種路徑的冒號當成遠端主機，所以先進資料夾、解在目前的資料夾。',
    'cd "$deploy"',
    'git -C "$GITHUB_WORKSPACE" archive HEAD | tar -xf -',
    'pnpm install --frozen-lockfile --prod',
    'node apps/server/src/main.ts --self-check',
    '# 伺服器用中文加空白的資料夾跑幾秒、正常關機（開資料庫、寫 log、關機時刪管理通道的通行碼）。',
    'node apps/server/src/main.ts --data-dir "$RUNNER_TEMP/伺服器 資料/istock" --port 0 --vault memory --clock fast --speed 60 --run-for 3',
  ]);
  // gate：一定會跑；scope/docs/history 必到且 success，只有明列的七個 job 在 docs_only==='true' 時允許 skipped。
  assert.match(jobs.gate, /^ {4}if: always\(\)$/m);
  assert.match(jobs.gate, /DOCS_ONLY: \$\{\{ needs\.scope\.outputs\.docs_only \}\}/);
  assert.match(jobs.gate, /const docsOnly=process\.env\.DOCS_ONLY==='true';const always=\['scope','docs','history'\];const skippable=new Set\(\['check','test','web','node22','linux-host','windows-test','windows'\]\);const n=JSON\.parse\(process\.env\.NEEDS\);const missing=always\.filter\(\(k\)=>!n\[k\]\);const bad=Object\.entries\(n\)\.filter\(\(\[k,j\]\)=>docsOnly&&skippable\.has\(k\)\?j\.result!=='skipped'&&j\.result!=='success':j\.result!=='success'\);if\(missing\.length\|\|bad\.length\)\{[^}]*process\.exit\(1\)\}/);
  // pnpm 的指令就是 CI 以為的那幾支。
  const scripts = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).scripts;
  assert.equal(scripts.test, 'node tools/run-tests.mjs');
  assert.equal(scripts.check, 'node tools/workspace-check.mjs');
  assert.equal(scripts.typecheck, 'tsc -p tsconfig.json && tsc -p apps/web/tsconfig.json && tsc -p apps/web/e2e/tsconfig.json');
  assert.equal(scripts.e2e, 'node tools/run-tests.mjs --e2e');
  // web（骨架第 5 段）：打包、掃打包的輸出、瀏覽器測試都在，順序不能換。
  assert.deepEqual(runs(jobs.web), [...install, 'pnpm exec playwright install --with-deps chromium', 'pnpm build:web', 'node tools/scan-build.mjs apps/web/dist', 'pnpm e2e --shard ${{ matrix.shard }}/${{ strategy.job-total }}']);
  // 每一份都有一台在跑：從 1 連續寫下去；共幾份由 GitHub 算（strategy.job-total），不會對不上。
  const shards = /^shard: \[(.+)\]$/.exec(matrix('web'))?.[1].split(', ').map(Number);
  assert.deepEqual(shards, shards.map((_, i) => i + 1));
});

test('現在的 repo 通過 --check', () => {
  const result = spawnSync(process.execPath, [TOOL, '--check'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
