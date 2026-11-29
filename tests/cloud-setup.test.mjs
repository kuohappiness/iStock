// .claude/hooks/cloud-setup.mjs 的測試：session 開場也把 repo 的 hook 重抄進使用者設定，重跑幾次結果一樣，只有專案資料夾就是 repo 時跳過（D-002）。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MISSING_WORDS_BLOCK } from '../tools/leak-scan.mjs';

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
  test('找不到清單：還沒打開「缺清單就擋」時只提醒，打開之後才說不放行', () => {
    const dirs = setup('words-missing');
    mkdirSync(join(dirs.repo, 'tools'));
    cpSync(fileURLToPath(new URL('../tools/leak-scan.mjs', import.meta.url)), join(dirs.repo, 'tools', 'leak-scan.mjs'));
    const result = spawnSync(process.execPath, [join(dirs.repo, '.claude', 'hooks', 'cloud-setup.mjs')], {
      cwd: dirs.repo, encoding: 'utf8', env: { ...process.env, HOME: dirs.home, CLAUDE_CODE_REMOTE: 'true', CLAUDE_PROJECT_DIR: dirs.repo, LEAK_SCAN_WORDS: '' },
    });
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, MISSING_WORDS_BLOCK ? /先不放行/ : /沒有比對私人字詞/);
    if (!MISSING_WORDS_BLOCK) assert.doesNotMatch(context, /先不放行/);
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
