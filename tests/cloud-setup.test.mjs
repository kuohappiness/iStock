// .claude/hooks/cloud-setup.mjs 的測試：session 開場也把 repo 的 hook 重抄進使用者設定，重跑幾次結果一樣，只有專案資料夾就是 repo 時跳過（D-002）；
// 固定版本的 Node 與 pnpm 雜湊對的才裝（docs/tasks/skeleton.md 第 0 段的 0-1）。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLAUDE_DIR = fileURLToPath(new URL('../.claude', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'cloud-setup-'));
after(() => rmSync(root, { recursive: true, force: true }));

/** 抄一份 .claude 到暫存的 repo 資料夾，給一個空的家目錄。 */
const setup = (name) => {
  const repo = join(root, name, 'repo');
  const home = join(root, name, 'home');
  mkdirSync(repo, { recursive: true });
  mkdirSync(home, { recursive: true });
  cpSync(CLAUDE_DIR, join(repo, '.claude'), { recursive: true });
  return { repo, home };
};
const run = ({ repo, home }, ...args) => spawnSync(process.execPath, [join(repo, '.claude', 'hooks', 'cloud-setup.mjs'), ...args], {
  cwd: repo, encoding: 'utf8', env: { ...process.env, HOME: home, CLAUDE_CODE_REMOTE: 'true', CLAUDE_PROJECT_DIR: repo },
});
const userSettings = ({ home }) => JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
const commands = (settings) => Object.values(settings.hooks ?? {}).flat().flatMap((group) => group.hooks.map((hook) => hook.command));

describe('cloud-setup：開場說私人字詞清單的狀態', () => {
  test('找不到清單：說先不放行（D-002 第 6 點）', () => {
    const dirs = setup('words-missing');
    mkdirSync(join(dirs.repo, 'tools'));
    for (const name of ['leak-scan.mjs', 'commit-progress.mjs', 'cloud-guard/paths.mjs']) cpSync(fileURLToPath(new URL(`../tools/${name}`, import.meta.url)), join(dirs.repo, 'tools', name));
    const result = spawnSync(process.execPath, [join(dirs.repo, '.claude', 'hooks', 'cloud-setup.mjs')], {
      cwd: dirs.repo, encoding: 'utf8', env: { ...process.env, HOME: dirs.home, CLAUDE_CODE_REMOTE: 'true', CLAUDE_PROJECT_DIR: dirs.repo, LEAK_SCAN_WORDS: '' },
    });
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /找不到私人字詞清單，先不放行/);
    assert.doesNotMatch(context, /沒有比對私人字詞/);
  });
});

describe('cloud-setup：把 repo 的 hook 接到使用者設定', () => {
  test('session 開場（不是 setup script）也會抄，路徑換成 repo 的絕對路徑', () => {
    const dirs = setup('session-start');
    const result = run(dirs);
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /Claude hook 已接到/);
    const settings = userSettings(dirs);
    const own = JSON.parse(readFileSync(join(CLAUDE_DIR, 'settings.json'), 'utf8'));
    assert.equal(commands(settings).length, commands(own).length);
    for (const command of commands(settings)) {
      assert.ok(command.includes(`${dirs.repo}/.claude/hooks/`), command);
      assert.ok(!command.includes('"$CLAUDE_PROJECT_DIR/.claude/hooks/block'), command);
    }
    // onFailure、timeout 這些欄位照抄。
    const preToolUse = settings.hooks.PreToolUse.flatMap((group) => group.hooks);
    assert.ok(preToolUse.every((hook) => hook.onFailure === 'block'));
  });
  test('重跑結果一樣；使用者設定裡別的東西不動', () => {
    const dirs = setup('idempotent');
    mkdirSync(join(dirs.home, '.claude'), { recursive: true });
    const other = { type: 'command', command: 'echo other' };
    writeFileSync(join(dirs.home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [other] }] } }));
    run(dirs, '--setup-script');
    const first = readFileSync(join(dirs.home, '.claude', 'settings.json'), 'utf8');
    run(dirs);
    run(dirs, '--setup-script');
    assert.equal(readFileSync(join(dirs.home, '.claude', 'settings.json'), 'utf8'), first);
    const settings = userSettings(dirs);
    assert.equal(settings.theme, 'dark');
    assert.deepEqual(settings.hooks.Stop, [{ hooks: [other] }]);
  });
  test('內容沒變就不重寫', () => {
    const dirs = setup('unchanged');
    run(dirs);
    const file = join(dirs.home, '.claude', 'settings.json');
    // 換成內容一樣、排版不同的檔：重跑後排版還在，就是沒有重寫。
    const compact = JSON.stringify(userSettings(dirs));
    writeFileSync(file, compact);
    const result = run(dirs);
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /內容沒變/);
    assert.equal(readFileSync(file, 'utf8'), compact);
  });
  test('原本只有自己讀得到（0600）的設定，重抄後權限不變', { skip: process.platform === 'win32' }, () => {
    const dirs = setup('mode');
    mkdirSync(join(dirs.home, '.claude'), { recursive: true });
    const file = join(dirs.home, '.claude', 'settings.json');
    writeFileSync(file, '{}\n');
    chmodSync(file, 0o600);
    run(dirs);
    assert.ok(commands(userSettings(dirs)).length > 0);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });
  test('設定是符號連結：改寫連到的檔，連結留著', { skip: process.platform === 'win32' }, () => {
    const dirs = setup('symlink');
    mkdirSync(join(dirs.home, '.claude'), { recursive: true });
    const real = join(dirs.home, 'dotfiles-settings.json');
    writeFileSync(real, JSON.stringify({ theme: 'dark' }));
    const file = join(dirs.home, '.claude', 'settings.json');
    symlinkSync(real, file);
    run(dirs);
    assert.ok(lstatSync(file).isSymbolicLink());
    const settings = JSON.parse(readFileSync(real, 'utf8'));
    assert.equal(settings.theme, 'dark');
    assert.ok(commands(settings).length > 0);
  });
  test('repo 的設定裡沒有 hook：保留上次抄的', () => {
    const dirs = setup('no-hooks');
    run(dirs);
    const before = readFileSync(join(dirs.home, '.claude', 'settings.json'), 'utf8');
    writeFileSync(join(dirs.repo, '.claude', 'settings.json'), '{}\n');
    const result = run(dirs);
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /沒有 Claude 的 hook，保留/);
    assert.equal(readFileSync(join(dirs.home, '.claude', 'settings.json'), 'utf8'), before);
  });
});

describe('cloud-setup：抄過去的 hook 什麼時候跳過', () => {
  const dirs = setup('skip');
  run(dirs);
  const bash = userSettings(dirs).hooks.PreToolUse.find((group) => group.matcher.includes('Bash')).hooks[0].command;
  const blocked = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: tmpdir() });
  const runCopy = (projectDir) => spawnSync('sh', ['-c', bash], {
    input: blocked, encoding: 'utf8', env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: dirs.home, CLAUDE_PROJECT_DIR: projectDir },
  });
  test('專案資料夾就是這個 repo：跳過（repo 自己的設定會跑）', { skip: process.platform === 'win32' }, () => {
    assert.equal(runCopy(dirs.repo).status, 0);
  });
  test('專案資料夾是別的資料夾：照樣檢查', { skip: process.platform === 'win32' }, () => {
    const result = runCopy(join(root, 'skip'));
    assert.equal(result.status, 2, result.stderr);
  });
  test('別的資料夾裡放了同名的 cloud-setup.mjs：照樣檢查', { skip: process.platform === 'win32' }, () => {
    const project = join(root, 'skip-fake');
    mkdirSync(join(project, '.claude', 'hooks'), { recursive: true });
    writeFileSync(join(project, '.claude', 'hooks', 'cloud-setup.mjs'), '');
    assert.equal(runCopy(project).status, 2);
  });
});

// 0-1（docs/tasks/skeleton.md 第 0 段）：開場裝 Node 26 與 pnpm，用假的下載來源（file:// 的壓縮檔）測。
describe('cloud-setup：裝固定版本的 Node 與 pnpm，雜湊對的才裝', { skip: process.platform === 'win32' }, () => {
  const toolchainOf = (dirs, { nodeHash, pnpmHash, slowPnpm } = {}) => {
    const make = (name, files) => {
      const src = join(dirs.repo, '..', `${name}-src`);
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(src, 'top', path)), { recursive: true });
        writeFileSync(join(src, 'top', path), text, { mode: 0o755 });
      }
      const archive = join(dirs.repo, '..', `${name}.tar.gz`);
      execFileSync('tar', ['-czf', archive, '-C', src, 'top']);
      return { url: `file://${archive}`, sha256: createHash('sha256').update(readFileSync(archive)).digest('hex') };
    };
    const calls = join(dirs.repo, '..', 'pnpm-calls.txt');
    const node = make('node', { 'bin/node': '#!/bin/sh\necho v26.0.0\n' });
    const pnpm = make('pnpm', { pnpm: `#!/bin/sh\n${slowPnpm ? 'sleep 20\n' : ''}echo "$*" >> '${calls}'\n` });
    const platform = `${process.platform}-${process.arch}`;
    const file = (spec, hash, bin) => ({ [platform]: { ...spec, sha256: hash?.(spec.sha256) ?? spec.sha256, strip: 1, bin } });
    mkdirSync(join(dirs.repo, 'tools'), { recursive: true });
    for (const name of ['toolchain.mjs', 'leak-scan.mjs', 'commit-progress.mjs', 'cloud-guard/paths.mjs']) cpSync(fileURLToPath(new URL(`../tools/${name}`, import.meta.url)), join(dirs.repo, 'tools', name));
    writeFileSync(join(dirs.repo, 'tools', 'toolchain.json'), JSON.stringify({
      node: { version: '26.0.0', files: file(node, nodeHash, 'bin') },
      pnpm: { version: '12.0.0', files: file(pnpm, pnpmHash, '.') },
    }));
    // 鎖檔裡有套件、還沒裝過：開場要跑 pnpm install --frozen-lockfile。
    writeFileSync(join(dirs.repo, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n\npackages:\n\n  x@1.0.0:\n    resolution: {integrity: sha512-AAAA}\n");
    return { calls };
  };
  const start = (dirs, extra = {}) => {
    const envFile = join(dirs.home, 'claude-env.sh');
    const result = spawnSync(process.execPath, [join(dirs.repo, '.claude', 'hooks', 'cloud-setup.mjs')], {
      cwd: dirs.repo, encoding: 'utf8', env: { ...process.env, HOME: dirs.home, CLAUDE_CODE_REMOTE: 'true', CLAUDE_PROJECT_DIR: dirs.repo, CLAUDE_ENV_FILE: envFile, ...extra },
    });
    assert.equal(result.status, 0, result.stderr);
    return { context: JSON.parse(result.stdout).hookSpecificOutput.additionalContext, envFile };
  };
  const toolDir = (dirs, name, version) => join(dirs.home, '.cache', 'istock', 'toolchain', `${name}-${version}-${process.platform}-${process.arch}`);
  const flip = (hex) => hex.slice(0, -1) + (hex.endsWith('0') ? '1' : '0');

  test('雜湊對：兩個都裝好，之後的指令用它們（CLAUDE_ENV_FILE），接著跑 pnpm install --frozen-lockfile', () => {
    const dirs = setup('toolchain-ok');
    const { calls } = toolchainOf(dirs);
    const { context, envFile } = start(dirs);
    assert.match(context, /node 26\.0\.0 下載、核對雜湊後裝好；pnpm 12\.0\.0 下載、核對雜湊後裝好/);
    assert.match(context, /pnpm install --frozen-lockfile 裝好了/);
    assert.equal(readFileSync(calls, 'utf8'), 'install --frozen-lockfile\n');
    const line = `export PATH='${join(toolDir(dirs, 'node', '26.0.0'), 'bin')}:${toolDir(dirs, 'pnpm', '12.0.0')}':"$PATH"`;
    assert.equal(readFileSync(envFile, 'utf8'), `${line}\n`);
    // 再開一次 session：沿用、不重複寫 PATH。
    assert.match(start(dirs).context, /node 26\.0\.0 已裝好，沿用；pnpm 12\.0\.0 已裝好，沿用/);
    assert.equal(readFileSync(envFile, 'utf8'), `${line}\n`);
  });

  test('整支有時間預算：pnpm install 超過剩下的時間就停下來、說逾時，前面幾步的說明照樣在，結束在 0', () => {
    const dirs = setup('toolchain-slow');
    const { calls } = toolchainOf(dirs, { slowPnpm: true });
    const began = Date.now();
    const { context } = start(dirs, { ISTOCK_SETUP_BUDGET_MS: '8000' });
    assert.ok(Date.now() - began < 15_000, '不能等假的 pnpm 睡完 20 秒');
    assert.match(context, /Claude hook 已接到/);
    assert.match(context, /pnpm 12\.0\.0 下載、核對雜湊後裝好/);
    assert.match(context, /pnpm install --frozen-lockfile 這步逾時/);
    assert.equal(existsSync(calls), false);
  });

  for (const [name, hashes] of [['node', { nodeHash: flip }], ['pnpm', { pnpmHash: flip }]]) {
    test(`${name} 的雜湊錯一個字：不裝那個 ${name}，開場說明寫出是哪一步、為什麼；pnpm install 不跑；照樣結束在 0`, () => {
      const dirs = setup(`toolchain-bad-${name}`);
      const { calls } = toolchainOf(dirs, hashes);
      const { context, envFile } = start(dirs);
      assert.match(context, new RegExp(`裝 ${name} 這步失敗：${name} \\S+ 下載的檔雜湊對不上 tools/toolchain\\.json，沒有安裝`));
      assert.match(context, /pnpm install 沒有跑：Node 26 或 pnpm 沒裝好/);
      const version = name === 'node' ? '26.0.0' : '12.0.0';
      assert.equal(existsSync(toolDir(dirs, name, version)), false);
      assert.equal(existsSync(calls), false);
      assert.equal(existsSync(envFile), false, '沒裝好就不改 PATH');
    });
  }
});

describe('cloud-setup：開場摘要（tools/in-flight.mjs）', () => {
  /** 放一支假的 tools/in-flight.mjs，用 stdin 給 SessionStart 的資料跑一次開場。 */
  const startWith = (name, script, { input = '{"source":"startup"}', args = [], env = {} } = {}) => {
    const dirs = setup(name);
    if (script !== undefined) {
      mkdirSync(join(dirs.repo, 'tools'), { recursive: true });
      writeFileSync(join(dirs.repo, 'tools', 'in-flight.mjs'), script);
    }
    const result = spawnSync(process.execPath, [join(dirs.repo, '.claude', 'hooks', 'cloud-setup.mjs'), ...args], {
      cwd: dirs.repo, encoding: 'utf8', input, env: { ...process.env, HOME: dirs.home, CLAUDE_CODE_REMOTE: 'true', CLAUDE_PROJECT_DIR: dirs.repo, ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const contextOf = (result) => JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  const PRINT = "console.log('開場摘要測試\\n決定編號：下一個可以用 D-999。');";

  test('新的 session：結果接在設定結果後面', () => {
    const context = contextOf(startWith('brief-startup', PRINT));
    assert.match(context, /^雲端環境設定：[^\n]*\n\n開場摘要測試\n決定編號：下一個可以用 D-999。$/);
  });

  test('沒給 stdin 的資料也當作新的 session；查不到 PR（exit 1）照樣附上它說的原因', () => {
    assert.match(contextOf(startWith('brief-no-input', PRINT, { input: '' })), /開場摘要測試/);
    const failing = "console.log('技術債：…'); console.error('查不到開著的 PR'); process.exit(1);";
    assert.match(contextOf(startWith('brief-fail', failing)), /技術債：…\n查不到開著的 PR$/);
  });

  test('接續舊的 session、setup script：不跑', () => {
    assert.doesNotMatch(contextOf(startWith('brief-resume', PRINT, { input: '{"source":"resume"}' })), /開場摘要測試/);
    // setup script 不只不印，也不跑（沒有對話；stdin 也可能一直開著，不能讀）：假的那支跑了會留下一個檔。
    const marker = "import { writeFileSync } from 'node:fs'; writeFileSync(new URL('ran', import.meta.url), ''); " + PRINT;
    const setupOut = startWith('brief-setup', marker, { args: ['--setup-script'] }).stdout;
    assert.doesNotMatch(setupOut, /開場摘要測試/);
    assert.equal(existsSync(join(root, 'brief-setup', 'repo', 'tools', 'ran')), false);
  });

  test('repo 裡沒有這支（舊的 commit）：不跑也不報錯', () => {
    const context = contextOf(startWith('brief-missing', undefined));
    assert.doesNotMatch(context, /開場摘要/);
  });

  test('卡住：逾時只寫一句，照樣結束在 0；時間不夠就不跑', () => {
    const hang = "console.log('現在在哪裡：前半'); setTimeout(() => {}, 60_000);";
    const context = contextOf(startWith('brief-hang', hang, { env: { ISTOCK_SETUP_BUDGET_MS: '8000' } }));
    assert.match(context, /開場摘要逾時，沒跑完，請手動跑 node tools\/in-flight\.mjs/);
    assert.match(context, /\n\n現在在哪裡：前半\n（沒跑完：逾時）$/, '逾時前印出的照附');
    assert.match(contextOf(startWith('brief-no-time', PRINT, { env: { ISTOCK_SETUP_BUDGET_MS: '3000' } })), /開場摘要沒有跑：時間不夠/);
  });

  test('太長：截斷到 8000 字', () => {
    const context = contextOf(startWith('brief-long', "console.log('字'.repeat(20000));"));
    const brief = context.slice(context.indexOf('\n\n') + 2);
    assert.ok(brief.startsWith('字'.repeat(8_000)) && brief.length < 8_100, String(brief.length));
    assert.match(context, /太長，截斷/);
  });
});
