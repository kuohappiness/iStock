// tools/ci-scope.mjs 的測試：純文件白名單、檔案模式防呆、分支全量比對（不能靠補一個文件 commit 繞過）、
// main 推送的 before 驗證、異常失敗閉合（docs_only=false）、以及經符號連結執行。
// 執行：node --test tests/ci-scope.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyEntries, evaluate, isDocOnlyPath, main, parseRawDiff } from '../tools/ci-scope.mjs';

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

test('isDocOnlyPath：只放行 docs/**/*.md 與根目錄 AGENTS/CLAUDE/README.md', () => {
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
  }
  for (const bad of [
    '',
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

test('分支推送：純文件改動回傳 true；先改程式再補文件 commit 不能繞過；合併 main 的程式改動不影響純文件分支', () => {
  const { root, git, put, commit } = makeRepo();

  // 1. 純文件分支（新增＋修改＋刪除）
  git(['checkout', '-q', '-b', 'docs-only']);
  put('docs/plans/new.md', '# new\n');
  put('AGENTS.md', '# rules v2\n');
  commit('docs update');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/docs-only' }).docsOnly, true);
  // 同一個純文件 commit 若以 tag 推送，仍必須判 false（不能走分支快速路徑）
  assert.equal(evaluate({ cwd: root, ref: 'refs/tags/v1.0.0' }).docsOnly, false);

  // 2. 先改程式、再補一個只改文件的 commit：整條分支比對 origin/main 仍判 false
  git(['checkout', '-q', '-b', 'code-then-docs', 'main']);
  put('apps/server/src/main.ts', 'export const x = 2;\n');
  commit('change code');
  put('docs/roadmap.md', '# roadmap v2\n');
  commit('change doc only in latest commit');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/code-then-docs' }).docsOnly, false);

  // 3. 改到 skill（.claude/skills/*.md）不能算純文件
  git(['checkout', '-q', '-b', 'skill-change', 'main']);
  put('.claude/skills/code-quality/review.md', '# review\n');
  commit('edit skill');
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/skill-change' }).docsOnly, false);

  // 4. 空 commit（和 origin/main 沒有檔案差異）採保守 false
  git(['checkout', '-q', '-b', 'empty-branch', 'main']);
  git(['commit', '-q', '--allow-empty', '-m', 'empty']);
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/empty-branch' }).docsOnly, false);

  // 5. main 前進了程式改動，純文件分支合併 main 後仍只改到文件 → true
  git(['checkout', '-q', 'main']);
  put('apps/server/src/main.ts', 'export const x = 99;\n');
  const main2 = commit('main code change');
  git(['update-ref', 'refs/remotes/origin/main', main2]);
  git(['checkout', '-q', 'docs-only']);
  git(['merge', '-q', '--no-edit', 'main']);
  assert.equal(evaluate({ cwd: root, ref: 'refs/heads/docs-only' }).docsOnly, true);
});

test('交錯合併（共同起點不唯一）與 --fetch 行為', () => {
  const { root, git, put, commit } = makeRepo();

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

test('check.yml 的 gate 腳本實測：scope/docs/history 必過，其餘只在 docs_only=true 時允許 skipped', () => {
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
  const allOk = { scope: 'success', docs: 'success', check: 'success', web: 'success', history: 'success', node22: 'success', windows: 'success' };
  const docsFast = { scope: 'success', docs: 'success', check: 'skipped', web: 'skipped', history: 'success', node22: 'skipped', windows: 'skipped' };

  assert.equal(runGate('false', allOk).status, 0, '非純文件全部 success 要過');
  assert.equal(runGate('true', docsFast).status, 0, '純文件跳過程式 job 要過');
  assert.equal(runGate('true', allOk).status, 0, '純文件全部 success 也過');
  assert.notEqual(runGate('false', docsFast).status, 0, '非純文件不能接受 skipped');
  assert.notEqual(runGate('', docsFast).status, 0, 'docs_only 空字串不能接受 skipped');
  assert.notEqual(runGate('true', { ...docsFast, scope: 'failure' }).status, 0, 'scope 失敗要擋');
  assert.notEqual(runGate('true', { ...docsFast, docs: 'failure' }).status, 0, 'docs 失敗要擋');
  assert.notEqual(runGate('true', { ...docsFast, history: 'failure' }).status, 0, 'history 失敗要擋');
  assert.notEqual(runGate('true', { ...docsFast, docs: 'skipped' }).status, 0, 'docs 被跳過要擋');
  assert.notEqual(runGate('true', { ...docsFast, check: 'failure' }).status, 0, '純文件時 check 失敗也要擋');
  assert.notEqual(runGate('false', { ...allOk, windows: 'cancelled' }).status, 0, '任一 job 被取消要擋');
});

