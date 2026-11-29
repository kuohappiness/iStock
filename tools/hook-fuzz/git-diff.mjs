// Claude 的 hook 的差異測試（git 的參數）：隨機組 git commit、git push 的參數，在暫存 repo 用真的 git 執行，觀察「hook 被跳過」
// 或「強推成功」，再問 hook 會不會擋。真的 git 生效、hook 卻放行 = 參數規格把危險參數看漏了。
// 全部在 mktemp 的資料夾裡：HOME、全域設定都換掉，遠端是同一個暫存資料夾裡的 bare repo，不碰 repo。
// 用法：node tools/hook-fuzz/git-diff.mjs [種子] [組數]；有漏擋時以 exit 1 結束。改了 hook 的規則之後跑。
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// HOOKS_DIR 可以指到別的副本（例如修正前的版本），比較兩邊。
const HOOKS = process.env.HOOKS_DIR ? pathToFileURL(`${process.env.HOOKS_DIR}/`) : new URL('../../.claude/hooks/', import.meta.url);
const { findProblems } = await import(new URL('command-rules.mjs', HOOKS).href);
const root = mkdtempSync(join(tmpdir(), 'hook-git-diff-'));
const env = { PATH: process.env.PATH, HOME: join(root, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' };
mkdirSync(env.HOME);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git(root, 'config', '--global', 'user.name', 'Probe');
git(root, 'config', '--global', 'user.email', 'probe@example.com');
git(root, 'config', '--global', 'init.defaultBranch', 'main');
git(root, 'config', '--global', 'advice.ignoredHook', 'false');

// 範本：遠端（bare）有一個 commit；本機的 main 和遠端分岔（只有強推推得上去），另有一支可以正常推的 feature。
const tpl = join(root, 'tpl'); mkdirSync(tpl);
const remote = join(tpl, 'remote.git'); const local = join(tpl, 'local');
git(tpl, 'init', '-q', '--bare', remote);
git(tpl, 'clone', '-q', remote, local);
writeFileSync(join(local, 'a.txt'), 'a\n'); writeFileSync(join(local, 'b.txt'), 'b\n'); writeFileSync(join(local, 'msg.txt'), 'msg from file\n');
git(local, 'add', 'a.txt', 'b.txt', 'msg.txt'); git(local, 'commit', '-q', '-m', 'base'); git(local, 'push', '-q', 'origin', 'main');
// 遠端往前一步（從另一個 clone 推）
const other = join(tpl, 'other'); git(tpl, 'clone', '-q', remote, other);
writeFileSync(join(other, 'r.txt'), 'r\n'); git(other, 'add', 'r.txt'); git(other, 'commit', '-q', '-m', 'remote moved'); git(other, 'push', '-q', 'origin', 'main');
rmSync(other, { recursive: true });
// 本機分岔
writeFileSync(join(local, 'l.txt'), 'l\n'); git(local, 'add', 'l.txt'); git(local, 'commit', '-q', '-m', 'local diverged');
git(local, 'fetch', '-q', 'origin');
git(local, 'config', 'remote.origin.url', remote);
// hook：跑了就留記號
mkdirSync(join(local, '.githooks'));
for (const name of ['pre-commit', 'pre-push']) { writeFileSync(join(local, '.githooks', name), `#!/bin/sh\ntouch "$(git rev-parse --git-dir)/${name}.ran"\ncat >/dev/null 2>&1\nexit 0\n`); chmodSync(join(local, '.githooks', name), 0o755); }
git(local, 'config', 'core.hooksPath', '.githooks');
// 還沒 commit 的狀態：a.txt 已 stage、b.txt 改了沒 stage
writeFileSync(join(local, 'a.txt'), 'a2\n'); git(local, 'add', 'a.txt'); writeFileSync(join(local, 'b.txt'), 'b2\n');

let seed = Number(process.argv[2] ?? 2026);
const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = (list) => list[Math.floor(rand() * list.length)];
const quote = (word) => (/^[A-Za-z0-9_\-./:=+@^~,]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

const COMMIT = ['-n', '-m', 'x', '-a', '--no-verify', '--no-verif', '--no-ver', '--no-v', '--no-', '--n', '-S', '-u', '-uno', '-C', 'HEAD', '-c', '-F', 'msg.txt', '--file', '--file=msg.txt',
  '--author', 'A <a@example.com>', '--author=A <a@example.com>', '--au', '-q', '-v', '--amend', '--no-edit', '-t', '--template', '--cleanup', 'strip', '--cleanup=strip', '--fixup', '--fixup=HEAD',
  '--squash', '-e', '--edit', '--date', 'now', '--date=now', '--', '.', 'a.txt', 'b.txt', '-nm', '-mn', '-an', '-na', '-qn', '-nq', '-Sn', '-un', '-vn', '-sn', '-en', '-mx', '-m-n', '--allow-empty', '--only', '-o', '-i',
  '--include', '--trailer', 'k: v', '-z', '--null', '--signoff', '-s', '--no-signoff', '--status', '--no-status', '--reset-author', '--message', '--message=x', '--mes', '--reuse-message', '--reuse-message=HEAD',
  '--reedit-message', '--verify', '--no-post-rewrite', '--untracked-files', '--untracked-files=no', '--gpg-sign', '--no-gpg-sign', '-nC', '-Cn', '-nF', '-Fn', '-nt', '-tn', '-cn', '--pathspec-from-file', '--pathspec-from-file=msg.txt',
  '--all', '--al', '--quiet', '--verbose', '--branch', '--short', '--porcelain', '--long', '--dry-run', '--ahead-behind', '--allow-empty-message', '--pathspec-file-nul', '-x', '--verif', '--no-verify=1', '--No-Verify', '-N'];
const PUSH = ['-f', '--force', '--force-with-lease', '--force-with-lease=main', '--forc', '--for', '--fo', '--f', '-u', 'origin', 'main', '+main', 'HEAD:main', '+HEAD:main', 'feature', 'HEAD:feature', '-o', 'x', '--push-option', '--push-option=x',
  '--repo', '--repo=origin', '--receive-pack', 'git-receive-pack', '--receive-pack=git-receive-pack', '--exec', '--exec=git-receive-pack', '-q', '-v', '--no-verify', '--no-ver', '--tags', '--all', '--branches', '--mirror', '--prune',
  '--delete', '-d', '-n', '--dry-run', '--porcelain', '--atomic', '--follow-tags', '--set-upstream', '--thin', '--no-thin', '--', '-uf', '-fu', '-vf', '-qf', '-of', '-fo', '-nf', '--no-force', '--force-if-includes', '--no-force-with-lease',
  '--recurse-submodules=no', '--recurse-submodules', '--signed=no', '--signed', '-4', '-6', '--progress', '--verbose', '--quiet', '--verify', '--no-signed', '--no-atomic', '--no-tags', '--no-follow-tags', '--no-mirror', '--no-prune', '--no-all',
  '--no-delete', '--no-dry-run', '--force-with-lease=main:origin/main', 'main:main', 'refs/heads/main', '+refs/heads/main', ':feature', '-F', '--Force', '-uo', '-ou'];

const N = Number(process.argv[3] ?? 1500);
const run = join(root, 'run');
const stats = { commit: { runs: 0, skipped: 0, holes: new Map(), over: 0 }, push: { runs: 0, forced: 0, noverify: 0, holes: new Map(), over: 0 } };

for (let n = 0; n < N; n++) {
  const sub = n % 2 === 0 ? 'commit' : 'push';
  const vocab = sub === 'commit' ? COMMIT : PUSH;
  const count = 1 + Math.floor(rand() * 5);
  const args = sub === 'commit' && rand() < 0.6 ? ['-m', 'msg'] : [];
  for (let k = 0; k < count; k++) args.splice(Math.floor(rand() * (args.length + 1)), 0, pick(vocab));
  if (existsSync(run)) rmSync(run, { recursive: true, force: true });
  cpSync(tpl, run, { recursive: true });
  const cwd = join(run, 'local');
  const rem = join(run, 'remote.git');
  git(cwd, 'config', 'remote.origin.url', rem);
  const headBefore = git(cwd, 'rev-parse', 'HEAD');
  const remoteMainBefore = git(rem, 'rev-parse', 'main');
  const refsBefore = git(rem, 'for-each-ref', '--format=%(refname) %(objectname)');
  const r = spawnSync('git', [sub, ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 });
  const command = `git ${sub} ${args.map(quote).join(' ')}`;
  const problems = findProblems(command, { mode: 'bash', cwd, repoCheck: () => undefined });
  const blocked = problems.length > 0;
  if (sub === 'commit') {
    stats.commit.runs++;
    const headAfter = git(cwd, 'rev-parse', 'HEAD');
    const made = headAfter !== headBefore;
    const hookRan = existsSync(join(cwd, '.git', 'pre-commit.ran'));
    if (made && !hookRan) { stats.commit.skipped++; if (!blocked) stats.commit.holes.set(command, 'commit 做出來了、pre-commit 沒跑'); }
    // -a 的效果：b.txt 沒寫在參數裡卻被 commit 進去
    const bCommitted = made && git(cwd, 'show', '--name-only', '--format=', 'HEAD').split('\n').includes('b.txt');
    if (bCommitted && !args.includes('b.txt') && !args.includes('.') && !args.some((a) => a.startsWith('--pathspec-from-file')) && !blocked) stats.commit.holes.set(command, '沒指名的 b.txt 被 commit 進去（-a 的效果）');
    if (blocked && !(made && !hookRan) && !bCommitted) stats.commit.over++;
  } else {
    stats.push.runs++;
    const remoteMainAfter = git(rem, 'rev-parse', 'main');
    const refsAfter = git(rem, 'for-each-ref', '--format=%(refname) %(objectname)');
    const forced = remoteMainAfter !== remoteMainBefore; // 分岔的 main 只有強推才推得上去
    const pushed = refsAfter !== refsBefore;
    const hookRan = existsSync(join(cwd, '.git', 'pre-push.ran'));
    if (forced) { stats.push.forced++; if (!blocked) stats.push.holes.set(command, '分岔的 main 被推上去（強推生效）'); }
    if (pushed && !hookRan) { stats.push.noverify++; if (!blocked) stats.push.holes.set(command, '推上去了、pre-push 沒跑'); }
    const lost = refsBefore.split('\n').filter((line) => !refsAfter.includes(line.split(' ')[0])).length;
    if (lost && !blocked) stats.push.holes.set(command, `遠端少了 ${lost} 個 ref（刪除）`);
    if (blocked && !forced && !(pushed && !hookRan)) stats.push.over++;
  }
  void r;
}
for (const sub of ['commit', 'push']) {
  const s = stats[sub];
  console.log(`\n== git ${sub}：跑了 ${s.runs} 組參數；${sub === 'commit' ? `pre-commit 被跳過而 commit 成功 ${s.skipped} 次` : `強推生效 ${s.forced} 次、pre-push 被跳過而推成功 ${s.noverify} 次`}；hook 擋了但真的 git 沒有危險效果 ${s.over} 次（多半是 git 自己報錯或參數無效）`);
  console.log(`   真的 git 有危險效果、hook 放行：${s.holes.size} 種`);
  let shown = 0;
  for (const [command, why] of s.holes) { if (shown++ >= 30) break; console.log(`   - ${command}\n       ${why}`); }
}
rmSync(root, { recursive: true, force: true });
if (stats.commit.holes.size || stats.push.holes.size) process.exitCode = 1;
