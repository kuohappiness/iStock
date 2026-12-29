// tools/ci-scope.mjs 的測試：純文件白名單、檔案模式防呆、分支全量比對（不能靠補一個文件 commit 繞過）、
// main 推送的 before 驗證、異常失敗閉合（docs_only=false）、以及經符號連結執行。
// 執行：node --test tests/ci-scope.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyEntries, evaluate, isDocOnlyPath, main, parseRawDiff, windowsPathProblem, windowsTreeProblems } from '../tools/ci-scope.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(REPO, 'tools', 'ci-scope.mjs');
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'ci-scope-'));
  temps.push(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, '.gitconfig-test'), GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('GIT_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].includes(key)) delete env[key];
  }
  const git = (args) => execFileSync('git', ['-c', 'user.name=ScopeTest', '-c', 'user.email=test@users.noreply.github.com', ...args], {
    cwd: root, encoding: 'utf8', env,
  }).trim();
  git(['init', '-q', '-b', 'main']);
  const put = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const commit = (message) => {
    git(['add', '-A']);
    git(['commit', '-q', '-m', message]);
    return git(['rev-parse', 'HEAD']);
  };
  put('AGENTS.md', '# rules\n');
  put('docs/roadmap.md', '# roadmap\n');
  put('apps/server/src/main.ts', 'export const x = 1;\n');
  const initial = commit('init');
  // 建立 refs/remotes/origin/main 模擬 CI 抓回的 origin/main。
  git(['update-ref', 'refs/remotes/origin/main', initial]);
  return { root, env, git, put, commit, initial };
}

test('isDocOnlyPath：只放行符合 Windows 規則且沒被產品測試直讀的 docs/**/*.md 與根目錄 AGENTS/CLAUDE/README.md', () => {
  for (const ok of [
    'AGENTS.md',
    'CLAUDE.md',
    'README.md',
    'docs/roadmap.md',
    'docs/plans/ai-collab.md',
    'docs/tasks/results/skeleton.md',
    'docs/中文 檔名.md',
  ]) {
    assert.equal(isDocOnlyPath(ok), true, ok);
    assert.equal(windowsPathProblem(ok), null, ok);
  }
  for (const bad of [
    '',
    'docs/plans/core-formats.md',
    'docs/notes/AUX.md',
    'docs/notes/AUX .md',
    'docs/notes/AUX   .extra.md',
    'docs/notes/COM¹.md',
    'docs/notes/COM².md',
    'docs/notes/LPT³ .md',
    'docs/COM¹/note.md',
    'docs/notes/con.md',
    'docs/PRN/note.md',
    'docs/COM1.md',
    'docs/LPT9.extra.md',
    'docs/a:b.md',
    'docs/a?b.md',
    'docs/foo./a.md',
    'docs/foo /a.md',
    'docs/a.md ',
    'docs/a.MD',
    'docs/a.mjs',
    'docs/a.json',
    'docs/a.html',
    'docs/.md',
    'docs/../AGENTS.md',
    '/docs/roadmap.md',
    'docs\\roadmap.md',
    'docs/a.md\n',
    '.claude/skills/code-quality/review.md',
    '.github/pull_request_template.md',
    '.github/workflows/check.yml',
    'installer/README.md',
    'tools/ci-scope.mjs',
    'apps/server/src/main.ts',
    'package.json',
  ]) {
    assert.equal(isDocOnlyPath(bad), false, bad);
  }
});

test('windowsTreeProblems：擋檔案對檔案、目錄對目錄、檔案對目錄的大小寫衝突與各層保留名稱', () => {
  assert.deepEqual(windowsTreeProblems(['docs/roadmap.md', 'docs/plans/ai-collab.md']), []);
  assert.ok(windowsTreeProblems(['docs/roadmap.md', 'docs/ROADMAP.md/notes.md']).some((p) => /同時取出檔案與目錄/.test(p.problem)));
  assert.ok(windowsTreeProblems(['docs/Notes/a.md', 'docs/notes/b.md']).some((p) => /目錄 .* 只差大小寫/.test(p.problem)));
  assert.ok(windowsTreeProblems(['docs/dup.md', 'docs/DUP.md']).some((p) => /互相覆蓋/.test(p.problem)));
  assert.ok(windowsTreeProblems(['docs/notes/AUX .md']).some((p) => /保留裝置名稱/.test(p.problem)));
  assert.ok(windowsTreeProblems(['docs/notes/COM¹.md']).some((p) => /保留裝置名稱/.test(p.problem)));
});

test('產品測試直接讀取的 Markdown 一律被快速路徑排除（含全 repo 掃描與多行呼叫）', () => {
  const extractReadDocs = (text) => {
    const out = [];
    for (const m of text.matchAll(/readFile(?:Sync)?\([\s\S]{0,400}?['"`]([^'"`\n]*docs\/[^'"`\n]+\.md)['"`]/g)) {
      out.push(posix.normalize(m[1].replace(/^(?:\.\.\/)+/, '')));
    }
    return out;
  };
  // 驗證掃描器本身同時抓得到單行與多行呼叫
  assert.deepEqual(extractReadDocs("readFileSync(new URL('../../../docs/a.md', import.meta.url))"), ['docs/a.md']);
  assert.deepEqual(extractReadDocs("readFileSync(\n  new URL(\n    '../../../docs/plans/multi.md',\n    import.meta.url,\n  ),\n  'utf8',\n)"), ['docs/plans/multi.md']);

  // 掃描範圍對齊 tools/run-tests.mjs（跳過 node_modules/.git/.local/dist，涵蓋 adapters/apps/packages/modules）
  const SKIP_DIRS = new Set(['node_modules', '.git', '.local', 'dist']);
  function walkTests(dir) {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkTests(full));
      else if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.e2e.ts')) out.push(full);
    }
    return out;
  }
  const found = new Set();
  for (const file of walkTests(REPO)) {
    const text = readFileSync(file, 'utf8');
    for (const rel of extractReadDocs(text)) {
      found.add(rel);
      assert.equal(isDocOnlyPath(rel), false, `${file} 讀取 ${rel}，不能放行純文件快速路徑`);
    }
  }
  assert.ok(found.has('docs/plans/core-formats.md'), '應掃到 manifest.test.ts 讀取的 docs/plans/core-formats.md');
});

test('parseRawDiff 與 classifyEntries：空差異、符號連結、可執行檔、rename 與壞格式一律失敗閉合', () => {
  assert.equal(classifyEntries([]).docsOnly, false);
  assert.equal(classifyEntries(null).docsOnly, false);
  assert.equal(parseRawDiff('garbage'), null);
  assert.equal(parseRawDiff(':100644 100644 aaaa bbbb R100\0docs/a.md\0docs/b.md\0'), null);
  assert.equal(parseRawDiff(':100644 100644 aaaa bbbb R100\0docs/a.md\0'), null);
  assert.equal(parseRawDiff(':100644 100644 aaaa bbbb C100\0docs/a.md\0'), null);

  const normal = parseRawDiff(':100644 100644 aaaa bbbb M\0docs/a.md\0:000000 100644 0000 cccc A\0docs/b.md\0:100644 000000 dddd 0000 D\0AGENTS.md\0');
  assert.equal(classifyEntries(normal).docsOnly, true);

  const symlink = parseRawDiff(':000000 120000 0000 aaaa A\0docs/link.md\0');
  assert.equal(classifyEntries(symlink).docsOnly, false);

  const execFile = parseRawDiff(':100644 100755 aaaa bbbb M\0docs/exec.md\0');
  assert.equal(classifyEntries(execFile).docsOnly, false);

  const submodule = parseRawDiff(':000000 160000 0000 aaaa A\0docs/sub.md\0');
  assert.equal(classifyEntries(submodule).docsOnly, false);

  const mixed = parseRawDiff(':100644 100644 aaaa bbbb M\0docs/a.md\0:100644 100644 cccc dddd M\0.claude/skills/discuss/SKILL.md\0');
  assert.equal(classifyEntries(mixed).docsOnly, false);
});

test('分支推送：純文件改動回傳 true；只改 core-formats.md、先改程式再補文件、改 skill、空 commit 或檔案與目錄相撞皆回傳 false', () => {
  const { root, git, put, commit } = makeRepo();

  // 1. 純文件分支（新增＋修改＋刪除）
  git(['checkout', '-q', '-b', 'docs-only']);
  put('docs/plans/new.md', '# new\n');
  put('AGENTS.md', '# rules v2\n');
  commit('docs update');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/docs-only' }).docsOnly, true);
  // 同一個純文件 commit 若以 tag 推送，仍必須判 false（不能走分支快速路徑）
  assert.equal(evaluate({ cwd: root, ref: 'refs/tags/v1.0.0' }).docsOnly, false);

  // 2. 只改被產品測試直讀的 docs/plans/core-formats.md → 必須跑全套（false）
  git(['checkout', '-q', '-b', 'core-formats-only', 'main']);
  put('docs/plans/core-formats.md', '# core formats\n');
  commit('edit core-formats');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/core-formats-only' }).docsOnly, false);

  // 3. 先改程式、再補一個只改文件的 commit：整條分支比對 origin/main 仍判 false
  git(['checkout', '-q', '-b', 'code-then-docs', 'main']);
  put('apps/server/src/main.ts', 'export const x = 2;\n');
  commit('change code');
  put('docs/roadmap.md', '# roadmap v2\n');
  commit('change doc only in latest commit');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/code-then-docs' }).docsOnly, false);

  // 4. 改到 skill（.claude/skills/*.md）不能算純文件
  git(['checkout', '-q', '-b', 'skill-change', 'main']);
  put('.claude/skills/code-quality/review.md', '# review\n');
  commit('edit skill');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/skill-change' }).docsOnly, false);

  // 5. 空 commit（和 origin/main 沒有檔案差異）採保守 false
  git(['checkout', '-q', '-b', 'empty-branch', 'main']);
  git(['commit', '-q', '--allow-empty', '-m', 'empty']);
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/empty-branch' }).docsOnly, false);

  // 6. 已有 docs/roadmap.md，新增 docs/ROADMAP.md/notes.md（檔案與目錄大小寫衝突）→ 判 false
  if (process.platform !== 'win32') {
    git(['checkout', '-q', '-b', 'file-dir-collision', 'main']);
    put('docs/ROADMAP.md/notes.md', '# collide\n');
    commit('collide with docs/roadmap.md');
    const collided = evaluate({ cwd: root, ref: 'refs/heads/file-dir-collision' });
    assert.equal(collided.docsOnly, false);
    assert.match(collided.reason, /Windows 路徑不相容/);
  }

  // 7. main 前進了程式改動，純文件分支合併 main 後仍只改到文件 → true
  git(['checkout', '-q', 'main']);
  put('apps/server/src/main.ts', 'export const x = 99;\n');
  const main2 = commit('main code change');
  git(['update-ref', 'refs/remotes/origin/main', main2]);
  git(['checkout', '-q', 'docs-only']);
  git(['merge', '-q', '--no-edit', 'main']);
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/docs-only' }).docsOnly, true);
});

test('tools/check.mjs 共用規則擋下保留名（含空白／上標）、結尾句點、檔案對目錄與大小寫相撞', { skip: process.platform === 'win32' }, () => {
  const { root, env, git, put } = makeRepo();
  for (const path of ['tools/check.mjs', 'tools/ci-scope.mjs', 'tools/leak-scan.mjs', 'tools/commit-progress.mjs', 'tools/cloud-guard/paths.mjs', 'tools/toolchain.mjs']) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(join(REPO, path), join(root, path));
  }
  const runCheck = () => spawnSync(process.execPath, ['tools/check.mjs'], {
    cwd: root, env: { ...env, CLAUDE_CODE_REMOTE: '', GITHUB_ACTIONS: 'true' }, encoding: 'utf8',
  });
  git(['add', 'tools']);
  assert.equal(runCheck().status, 0, '正常檔案應通過');

  // 1. Windows 保留裝置名稱（含副檔名前空白與上標數字）
  for (const badPath of ['docs/notes/AUX.md', 'docs/notes/AUX .md', 'docs/notes/COM¹.md']) {
    put(badPath, '# reserved\n');
    git(['add', badPath]);
    const res = runCheck();
    assert.notEqual(res.status, 0, badPath);
    assert.match(res.stderr, /Windows 保留裝置名稱/, badPath);
    git(['rm', '-qf', badPath]);
  }

  // 2. 路徑段結尾句點
  put('docs/bad./note.md', '# dot\n');
  git(['add', 'docs/bad./note.md']);
  const dot = runCheck();
  assert.notEqual(dot.status, 0);
  assert.match(dot.stderr, /空白或句點結尾/);
  git(['rm', '-qf', 'docs/bad./note.md']);

  // 3. 檔案對檔案大小寫相撞
  put('docs/dup.md', '# lower\n');
  put('docs/DUP.md', '# upper\n');
  git(['add', 'docs/dup.md', 'docs/DUP.md']);
  const dup = runCheck();
  assert.notEqual(dup.status, 0);
  assert.match(dup.stderr, /只差大小寫/);
  git(['rm', '-qf', 'docs/dup.md', 'docs/DUP.md']);

  // 4. 檔案對目錄大小寫相撞（已有 docs/roadmap.md，新增 docs/ROADMAP.md/notes.md）
  put('docs/ROADMAP.md/notes.md', '# collide\n');
  git(['add', 'docs/ROADMAP.md/notes.md']);
  const fileDir = runCheck();
  assert.notEqual(fileDir.status, 0);
  assert.match(fileDir.stderr, /同時取出檔案與目錄/);
  git(['rm', '-qf', 'docs/ROADMAP.md/notes.md']);

  // 5. 目錄對目錄大小寫相撞
  put('docs/Notes/a.md', '# a\n');
  put('docs/notes/b.md', '# b\n');
  git(['add', 'docs/Notes/a.md', 'docs/notes/b.md']);
  const dirCase = runCheck();
  assert.notEqual(dirCase.status, 0);
  assert.match(dirCase.stderr, /目錄 .* 只差大小寫/);
});

test('交錯合併（共同起點不唯一）與 --fetch 成功／失敗行為', () => {
  const { root, env, git, put, commit } = makeRepo();

  // 構造交錯合併：branch-a 與 branch-b 互相合併，產生 2 個共同起點
  git(['checkout', '-q', '-b', 'branch-a', 'main']);
  put('docs/a.md', '# a\n');
  const a1 = commit('a1');

  git(['checkout', '-q', '-b', 'branch-b', 'main']);
  put('docs/b.md', '# b\n');
  const b1 = commit('b1');

  git(['checkout', '-q', 'branch-a']);
  git(['merge', '-q', '--no-edit', b1]);
  put('docs/a2.md', '# a2\n');
  const a2 = commit('a2');

  git(['checkout', '-q', 'branch-b']);
  git(['merge', '-q', '--no-edit', a1]);
  put('docs/b2.md', '# b2\n');
  commit('b2');

  // 把 origin/main 指到 a2，此時 HEAD (branch-b) 與 origin/main 有 2 個 merge-base（a1 與 b1）
  git(['update-ref', 'refs/remotes/origin/main', a2]);
  const crissCross = evaluate({ cwd: root, ref: 'refs/heads/branch-b' });
  assert.equal(crissCross.docsOnly, false);
  assert.match(crissCross.reason, /共同起點不唯一/);

  // 沒有設定 origin 時，--fetch 抓取失敗應失敗閉合回傳 false
  const fetchFail = evaluate({ cwd: root, ref: 'refs/heads/branch-b', fetchMain: true });
  assert.equal(fetchFail.docsOnly, false);
  assert.match(fetchFail.reason, /抓取 origin\/main 失敗/);

  // 隔離本機 bare remote：抓取前 origin/main 落後一個程式 commit（判 false），--fetch 後更新 origin/main 改判 true
  const bare = mkdtempSync(join(tmpdir(), 'ci-scope-bare-'));
  const work = mkdtempSync(join(tmpdir(), 'ci-scope-work-'));
  temps.push(bare, work);
  const runGit = (cwd, args) => execFileSync('git', ['-c', 'user.name=ScopeTest', '-c', 'user.email=test@users.noreply.github.com', ...args], {
    cwd, encoding: 'utf8', env,
  }).trim();
  runGit(bare, ['init', '-q', '--bare', '-b', 'main']);
  runGit(work, ['clone', '-q', pathToFileURL(bare).href, '.']);
  writeFileSync(join(work, 'app.ts'), 'export const v = 1;\n');
  runGit(work, ['add', 'app.ts']);
  runGit(work, ['commit', '-q', '-m', 'init']);
  const staleMain = runGit(work, ['rev-parse', 'HEAD']);
  runGit(work, ['push', '-q', 'origin', 'main']);

  // main 前進一個程式 commit 並推上 remote
  writeFileSync(join(work, 'app.ts'), 'export const v = 2;\n');
  runGit(work, ['add', 'app.ts']);
  runGit(work, ['commit', '-q', '-m', 'main code update']);
  runGit(work, ['push', '-q', 'origin', 'main']);

  // 從新版 main 開純文件分支
  runGit(work, ['checkout', '-q', '-b', 'docs-after-main']);
  mkdirSync(join(work, 'docs'), { recursive: true });
  writeFileSync(join(work, 'docs', 'note.md'), '# note\n');
  runGit(work, ['add', 'docs/note.md']);
  runGit(work, ['commit', '-q', '-m', 'doc only']);

  // 把本機 refs/remotes/origin/main 倒回舊版，模擬 checkout 未抓到最新 origin/main
  runGit(work, ['update-ref', 'refs/remotes/origin/main', staleMain]);
  assert.equal(evaluate({ cwd: work, ref: 'refs/heads/docs-after-main', fetchMain: false }).docsOnly, false, '抓取前比對舊 origin/main 會看到程式改動');
  assert.equal(evaluate({ cwd: work, ref: 'refs/heads/docs-after-main', fetchMain: true }).docsOnly, true, '--fetch 抓回最新 origin/main 後應判純文件');
});

test('分支把 docs/*.md 改成符號連結時判 false', { skip: process.platform === 'win32' }, () => {
  const { root, git, commit } = makeRepo();
  git(['checkout', '-q', '-b', 'symlink-doc', 'main']);
  symlinkSync('../package.json', join(root, 'docs', 'link.md'));
  commit('add symlink');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/symlink-doc' }).docsOnly, false);
});

test('main 推送與異常情況：驗證 before 祖先關係，缺 before、全 0、非祖先、tag 推送、缺 origin/main 一律 false', () => {
  const { root, git, put, commit, initial } = makeRepo();

  // 非分支推送（tag、空 ref）
  assert.equal(evaluate({ cwd: root, ref: 'refs/tags/v1.0.0' }).docsOnly, false);
  assert.equal(evaluate({ cwd: root, ref: '' }).docsOnly, false);

  // 找不到 origin/main → 失敗閉合
  git(['checkout', '-q', '-b', 'orphan-check', 'main']);
  put('docs/a.md', '# a\n');
  commit('doc');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/orphan-check', mainRef: 'refs/remotes/origin/missing' }).docsOnly, false);

  // main 推送：只改文件
  git(['checkout', '-q', 'main']);
  put('docs/roadmap.md', '# roadmap v3\n');
  const mainDoc = commit('main doc');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/main', before: initial }).docsOnly, true);
  // before 缺、全 0、等於 HEAD、或不是祖先（給另條分支的 commit）
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/main', before: '' }).docsOnly, false);
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/main', before: '0'.repeat(40) }).docsOnly, false);
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/main', before: mainDoc }).docsOnly, false);
  const side = git(['rev-parse', 'orphan-check']);
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/main', before: side }).docsOnly, false);

  // main 推送：包含程式改動
  put('apps/server/src/main.ts', 'export const x = 3;\n');
  commit('main code');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/main', before: mainDoc }).docsOnly, false);
});

test('CLI 寫入 GITHUB_OUTPUT 並支援經符號連結執行；未知參數 exit 2', { skip: process.platform === 'win32' }, () => {
  const { root, env, git, put, commit } = makeRepo();
  git(['checkout', '-q', '-b', 'cli-docs', 'main']);
  put('docs/cli.md', '# cli\n');
  commit('cli doc');

  const outFile = join(root, 'gh-output.txt');
  assert.equal(main(['--ref', 'refs/heads/cli-docs', '--github-output', outFile], root), 0);
  assert.equal(readFileSync(outFile, 'utf8'), 'docs_only=true\n');

  assert.equal(main(['--unknown'], root), 2);

  // 經符號連結執行
  const link = join(root, 'repo-link');
  symlinkSync(REPO, link);
  const res = spawnSync(process.execPath, [join(link, 'tools', 'ci-scope.mjs'), '--ref', 'refs/heads/cli-docs'], {
    cwd: root, env, encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^docs_only=true/m);
});

test('check.yml 的 gate 腳本實測：scope/docs/history 必到且必過，只有明列的六個 job 在 docs_only=true 時允許 skipped', () => {
  const workflow = readFileSync(join(REPO, '.github', 'workflows', 'check.yml'), 'utf8');
  const gateBlock = workflow.split(/^ {2}gate:$/m)[1];
  const script = /node -e "([^"]+)"/.exec(gateBlock)?.[1];
  assert.ok(script, '找不到 gate 的 node -e 腳本');
  const runGate = (docsOnly, results) => {
    const needs = Object.fromEntries(Object.entries(results).map(([k, result]) => [k, { result }]));
    return spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, DOCS_ONLY: docsOnly, NEEDS: JSON.stringify(needs) },
      encoding: 'utf8',
    });
  };
  const allOk = { scope: 'success', docs: 'success', check: 'success', test: 'success', web: 'success', history: 'success', node22: 'success', 'linux-host': 'success', 'windows-test': 'success', windows: 'success' };
  const docsFast = { scope: 'success', docs: 'success', check: 'skipped', test: 'skipped', web: 'skipped', history: 'success', node22: 'skipped', 'linux-host': 'skipped', 'windows-test': 'skipped', windows: 'skipped' };

  assert.equal(runGate('false', allOk).status, 0, '非純文件全部 success 要過');
  assert.equal(runGate('true', docsFast).status, 0, '純文件跳過七個程式 job 要過');
  assert.equal(runGate('true', allOk).status, 0, '純文件全部 success 也過');
  assert.notEqual(runGate('false', docsFast).status, 0, '非純文件不能接受 skipped');
  assert.notEqual(runGate('', docsFast).status, 0, 'docs_only 空字串不能接受 skipped');
  assert.notEqual(runGate('true', { ...docsFast, scope: 'failure' }).status, 0, 'scope 失敗要擋');
  assert.notEqual(runGate('true', { ...docsFast, docs: 'failure' }).status, 0, 'docs 失敗要擋');
  assert.notEqual(runGate('true', { ...docsFast, history: 'failure' }).status, 0, 'history 失敗要擋');
  assert.notEqual(runGate('true', { ...docsFast, docs: 'skipped' }).status, 0, 'docs 被跳過要擋');
  assert.notEqual(runGate('true', { ...docsFast, check: 'failure' }).status, 0, '純文件時 check 失敗也要擋');
  assert.notEqual(runGate('false', { ...allOk, windows: 'cancelled' }).status, 0, '任一 job 被取消要擋');
  for (const job of ['check', 'test', 'web', 'node22', 'linux-host', 'windows-test', 'windows']) {
    assert.notEqual(runGate('false', { ...allOk, [job]: 'failure' }).status, 0, `${job} 失敗要擋`);
    assert.notEqual(runGate('false', { ...allOk, [job]: 'skipped' }).status, 0, `${job} 在非純文件時被跳過要擋`);
  }
  assert.notEqual(runGate('true', { ...docsFast, extra: 'skipped' }).status, 0, '未列明的新 job 被跳過要擋');
  const { history: _omit, ...noHistory } = docsFast;
  assert.notEqual(runGate('true', noHistory).status, 0, '必跑 job 缺席要擋');
});

