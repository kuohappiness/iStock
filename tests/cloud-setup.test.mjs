// .claude/hooks/cloud-setup.mjs 的測試：session 開場也把 repo 的 hook 重抄進使用者設定，重跑幾次結果一樣（D-002）。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
});
