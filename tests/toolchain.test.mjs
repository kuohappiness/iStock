// tools/toolchain.mjs、pnpm 的套件安全設定與 tools/check.mjs 的鎖檔比對的測試（docs/tasks/skeleton.md 第 0 段的 0-1～0-3）。
// 執行：node --test tests/*.test.mjs
// 0-2 要真的 pnpm：用 tools/toolchain.mjs 裝好的那個（雲端開場與 CI 的 check 都會裝）。找不到時略過並寫原因；
// 環境變數 ISTOCK_REQUIRE_TOOLCHAIN=1（CI 的 check）時算失敗。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hashWordList } from '../tools/leak-scan.mjs';
import { install, installedBin, installState, loadToolchain, lockBody, platformKey, sha256 } from '../tools/toolchain.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const temps = [];
const tempDir = (name) => {
  const dir = mkdtempSync(join(tmpdir(), `toolchain-${name}-`));
  temps.push(dir);
  return dir;
};
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

/** 假的下載來源：一個 tar.gz，裡面是 <top>/<files>；回傳 file:// 網址與 SHA-256。 */
function fakeArchive(dir, name, files) {
  const src = join(dir, `${name}-src`);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(src, 'top', path)), { recursive: true });
    writeFileSync(join(src, 'top', path), text, { mode: 0o755 });
  }
  const archive = join(dir, `${name}.tar.gz`);
  execFileSync('tar', ['-czf', archive, '-C', src, 'top']);
  return { url: `file://${archive}`, sha256: sha256(archive) };
}

/** 一個工具的 toolchain.json 內容（只有這個平台）。 */
const entry = (version, file, bin) => ({ version, files: { [platformKey()]: { ...file, strip: 1, bin } } });
/** 把十六進位的最後一個字換掉：雜湊錯一個字。 */
const flip = (hex) => hex.slice(0, -1) + (hex.endsWith('0') ? '1' : '0');

describe('toolchain：下載、核對雜湊才安裝', { skip: process.platform === 'win32' }, () => {
  test('雜湊對：裝進 ~/.cache/istock/toolchain/，重跑沿用；toolchain.json 換了檔就重裝', () => {
    const dir = tempDir('ok');
    const home = join(dir, 'home');
    const toolchain = { node: entry('1.0.0', fakeArchive(dir, 'node', { 'bin/node': '#!/bin/sh\necho v1.0.0\n' }), 'bin') };
    const first = install('node', { toolchain, home });
    assert.match(first.note, /下載、核對雜湊後裝好/);
    assert.equal(first.bin, join(home, '.cache', 'istock', 'toolchain', `node-1.0.0-${platformKey()}`, 'bin'));
    assert.equal(execFileSync(join(first.bin, 'node'), { encoding: 'utf8' }).trim(), 'v1.0.0');
    assert.match(install('node', { toolchain, home }).note, /已裝好，沿用/);
    assert.equal(installedBin('node', { toolchain, home }), first.bin);
    // 同一個版本號，toolchain.json 換成另一個檔（雜湊不同）：舊的不算裝好，重新下載。
    const other = { node: entry('1.0.0', fakeArchive(dir, 'node2', { 'bin/node': '#!/bin/sh\necho v1.0.0-b\n' }), 'bin') };
    assert.equal(installedBin('node', { toolchain: other, home }), undefined);
    assert.match(install('node', { toolchain: other, home }).note, /下載、核對雜湊後裝好/);
    assert.equal(execFileSync(join(first.bin, 'node'), { encoding: 'utf8' }).trim(), 'v1.0.0-b');
    // 下載與解開用的暫存檔都清掉了。
    assert.deepEqual(readdirSync(join(home, '.cache', 'istock', 'toolchain')), [`node-1.0.0-${platformKey()}`]);
  });

  test('雜湊錯一個字：不安裝、不留下半套，錯誤說雜湊對不上', () => {
    const dir = tempDir('bad');
    const home = join(dir, 'home');
    const file = fakeArchive(dir, 'pnpm', { pnpm: '#!/bin/sh\necho 9.9.9\n' });
    const toolchain = { pnpm: entry('9.9.9', { ...file, sha256: flip(file.sha256) }, '.') };
    assert.throws(() => install('pnpm', { toolchain, home }), /雜湊對不上 tools\/toolchain\.json，沒有安裝/);
    assert.equal(installedBin('pnpm', { toolchain, home }), undefined);
    assert.deepEqual(readdirSync(join(home, '.cache', 'istock', 'toolchain')), []);
  });

  test('解開後沒有主程式（壓縮檔的層數變了）：不安裝，不會被當成裝好', () => {
    const dir = tempDir('nomain');
    const home = join(dir, 'home');
    const toolchain = { pnpm: entry('9.9.9', fakeArchive(dir, 'pnpm', { 'package/pnpm': '#!/bin/sh\n' }), '.') };
    assert.throws(() => install('pnpm', { toolchain, home }), /解開後找不到主程式，沒有安裝/);
    assert.equal(installedBin('pnpm', { toolchain, home }), undefined);
    assert.deepEqual(readdirSync(join(home, '.cache', 'istock', 'toolchain')), []);
  });

  test('時間不夠：不開始下載，說時間不夠', () => {
    const dir = tempDir('late');
    const home = join(dir, 'home');
    const toolchain = { node: entry('1.0.0', fakeArchive(dir, 'node', { 'bin/node': '#!/bin/sh\n' }), 'bin') };
    assert.throws(() => install('node', { toolchain, home, deadline: Date.now() + 1_000 }), /node 1\.0\.0 沒有下載：時間不夠/);
    assert.equal(installedBin('node', { toolchain, home }), undefined);
  });

  test('下載失敗：訊息說是哪一步，不帶指令列與本機路徑', () => {
    const home = join(tempDir('fail'), 'home');
    const toolchain = { node: entry('1.0.0', { url: 'file:///nonexistent/node.tar.gz', sha256: '0'.repeat(64) }, 'bin') };
    assert.throws(() => install('node', { toolchain, home }), (error) => {
      assert.match(error.message, /^下載 node 1\.0\.0 失敗：/);
      assert.equal(error.message.includes(home), false, error.message);
      return true;
    });
  });

  test('這個平台沒有檔、雜湊格式不對：丟出錯誤，不下載', () => {
    const home = join(tempDir('spec'), 'home');
    assert.throws(() => install('node', { toolchain: { node: { version: '1', files: {} } }, home }), /沒有 node 在 .+ 的檔/);
    assert.throws(() => install('node', { toolchain: { node: entry('1', { url: 'file:///nonexistent', sha256: 'ABC' }, 'bin') }, home }), /sha256 不是 64 個/);
    assert.equal(existsSync(join(home, '.cache')), false);
  });

  test('repo 的 toolchain.json：Node 26、和 package.json 的 pnpm 同一版，網址都是 https、雜湊都是 64 個十六進位字', () => {
    const toolchain = loadToolchain();
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
    assert.match(toolchain.node.version, /^26\./);
    assert.equal(pkg.packageManager, `pnpm@${toolchain.pnpm.version}`);
    assert.match(pkg.engines.node, new RegExp(`^>=${toolchain.node.version.replaceAll('.', '\\.')} <27$`));
    for (const tool of Object.values(toolchain)) {
      for (const file of Object.values(tool.files)) {
        assert.match(file.url, /^https:\/\//);
        assert.match(file.sha256, /^[0-9a-f]{64}$/);
        assert.ok(file.url.includes(tool.version), file.url);
      }
    }
  });
});

test('repo 的 pnpm-workspace.yaml：套件安全設定的值（D-004 第 8 點；改了要先和使用者談）', () => {
  const text = readFileSync(join(REPO, 'pnpm-workspace.yaml'), 'utf8');
  const value = (name) => new RegExp(`^${name}: (.+)$`, 'm').exec(text)?.[1];
  assert.equal(value('allowBuilds'), '{}', '要跑安裝腳本的套件逐一列，列之前先問');
  assert.ok(Number(value('minimumReleaseAge')) >= 7 * 24 * 60, '發佈滿 7 天（分鐘）');
  assert.equal(value('minimumReleaseAgeIgnoreMissingTime'), 'false');
  assert.equal(value('trustPolicy'), 'no-downgrade');
  assert.equal(value('blockExoticSubdeps'), 'true');
  assert.equal(value('engineStrict'), 'true');
  assert.equal(value('savePrefix'), "''");
  assert.doesNotMatch(text, /^(?:dangerouslyAllowAllBuilds|minimumReleaseAgeExclude|trustPolicyExclude):/m, '例外要逐一列、寫為什麼，這個測試跟著改');
});

describe('installState：裝好的套件和鎖檔比內容', () => {
  const LOCK = "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      x:\n        specifier: 1.0.0\n        version: 1.0.0\n\npackages:\n\n  x@1.0.0:\n    resolution: {integrity: sha512-AAAA}\n";
  const ENV = "---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    packageManagerDependencies: {}\n\n---\n";
  const root = (installed) => {
    const dir = tempDir('state');
    if (installed !== undefined) {
      mkdirSync(join(dir, 'node_modules', '.pnpm'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', '.pnpm', 'lock.yaml'), installed);
    }
    return dir;
  };
  test('pnpm 12 的鎖檔：前面那份 pnpm 自己的鎖不算', () => assert.equal(lockBody(ENV + LOCK), LOCK));
  test('一樣：current；CRLF 也算一樣', () => {
    assert.equal(installState({ root: root(LOCK), lockfile: ENV + LOCK }), 'current');
    assert.equal(installState({ root: root(LOCK.replaceAll('\n', '\r\n')), lockfile: ENV + LOCK }), 'current');
  });
  test('鎖檔改了：stale', () => assert.equal(installState({ root: root(LOCK), lockfile: ENV + LOCK.replace('1.0.0:', '1.0.1:') }), 'stale'));
  test('從沒裝過：有套件是 not-installed，沒有套件是 no-packages', () => {
    assert.equal(installState({ root: root(), lockfile: ENV + LOCK }), 'not-installed');
    const linksOnly = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  packages/a:\n    dependencies:\n      b:\n        specifier: workspace:*\n        version: link:../b\n\n  packages/b: {}\n";
    assert.equal(installState({ root: root(), lockfile: linksOnly }), 'not-installed', '只有 workspace 之間的相依也要裝，pnpm 才會建連結');
    assert.equal(installState({ root: root(), lockfile: `${ENV}lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n` }), 'no-packages');
  });
  test('沒有鎖檔：no-lockfile', () => assert.equal(installState({ root: root() }), 'no-lockfile'));
});

describe('check.mjs：鎖檔和裝好的套件對不上就擋（0-3）', { skip: process.platform === 'win32' }, () => {
  const BODY = "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      x:\n        specifier: 1.0.0\n        version: 1.0.0\n\npackages:\n\n  x@1.0.0:\n    resolution: {integrity: sha512-AAAA}\n";
  const NEXT = BODY.replaceAll('1.0.0', '1.0.1');
  const setup = () => {
    const dir = tempDir('check');
    mkdirSync(join(dir, 'tools'));
    for (const name of ['check.mjs', 'ci-scope.mjs', 'leak-scan.mjs', 'commit-progress.mjs', 'cloud-guard/paths.mjs', 'toolchain.mjs']) cpSync(join(REPO, 'tools', name), join(dir, 'tools', name));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@users.noreply.github.com', ...args], { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    writeFileSync(join(dir, 'pnpm-lock.yaml'), BODY);
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    git('add', '--', 'tools', 'pnpm-lock.yaml', '.gitignore');
    const installed = (text) => {
      mkdirSync(join(dir, 'node_modules', '.pnpm'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', '.pnpm', 'lock.yaml'), text);
    };
    const env = { ...process.env, LEAK_SCAN_WORDS: hashWordList(['zzqqxxww']), CLAUDE_CODE_REMOTE: 'true' };
    const check = (...args) => spawnSync(process.execPath, ['tools/check.mjs', ...args], { cwd: dir, encoding: 'utf8', env });
    return { dir, git, installed, check };
  };

  test('鎖檔改了但沒重新安裝：失敗並說要重新安裝；重新安裝之後通過', () => {
    const { dir, installed, check } = setup();
    installed(BODY);
    assert.equal(check().status, 0, check().stderr);
    writeFileSync(join(dir, 'pnpm-lock.yaml'), NEXT);
    const stale = check();
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /pnpm-lock\.yaml +鎖檔和裝好的套件對不上.*跑 pnpm install --frozen-lockfile/);
    // pnpm install 會把鎖檔的主體抄到 node_modules/.pnpm/lock.yaml（下面 0-2 用真的 pnpm 驗）。
    installed(NEXT);
    assert.equal(check().status, 0, check().stderr);
  });

  test('--staged 比的是暫存區的鎖檔', () => {
    const { dir, git, installed, check } = setup();
    installed(BODY);
    assert.equal(check('--staged').status, 0, check('--staged').stderr);
    writeFileSync(join(dir, 'pnpm-lock.yaml'), NEXT);
    git('add', '--', 'pnpm-lock.yaml');
    assert.equal(check('--staged').status, 1);
    installed(NEXT);
    assert.equal(check('--staged').status, 0, check('--staged').stderr);
  });

  test('從沒裝過套件：只提醒、不擋', () => {
    const { check } = setup();
    const result = check();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /還沒裝套件/);
  });
});

// 0-2：repo 的 pnpm-workspace.yaml 擋下套件安裝時的腳本。用 tools/toolchain.mjs 裝好的 pnpm 與 Node；不經網路（--offline、只用本機的假套件）。
const pnpmBin = (() => { try { return installedBin('pnpm'); } catch { return undefined; } })();
const nodeBin = (() => { try { return installedBin('node'); } catch { return undefined; } })();
const noPnpm = !pnpmBin || !nodeBin ? 'tools/toolchain.mjs 還沒裝 Node 26 與 pnpm（node tools/toolchain.mjs install node pnpm）' : false;
if (noPnpm && process.env.ISTOCK_REQUIRE_TOOLCHAIN === '1') test('這裡一定要有 tools/toolchain.mjs 裝好的 Node 與 pnpm', () => assert.fail(noPnpm));

describe('pnpm：repo 的設定不跑套件安裝時的腳本（0-2）', { skip: noPnpm }, () => {
  const workspace = (deps) => {
    const dir = tempDir('pnpm');
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
    delete pkg.packageManager; // 不讓 pnpm 去網路上解析自己的版本：這個測試不經網路
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, devDependencies: deps }));
    cpSync(join(REPO, 'pnpm-workspace.yaml'), join(dir, 'pnpm-workspace.yaml'));
    return dir;
  };
  const fakePackage = (dir, name, scripts) => {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, 'package.json'), JSON.stringify({ name, version: '1.0.0', scripts }));
    writeFileSync(join(dir, name, 'index.js'), 'module.exports = 1;\n');
  };
  const pnpm = (dir, ...args) => spawnSync(join(pnpmBin, 'pnpm'), args, {
    cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${nodeBin}:${pnpmBin}:${process.env.PATH}`, CI: 'true' },
  });

  test('有安裝時的腳本、不在允許清單：腳本沒跑（記號檔不存在），安裝失敗並說是哪個套件', () => {
    const dir = workspace({ evil: 'file:./evil' });
    const mark = join(dir, 'ran');
    const write = (suffix) => `node -e "require('fs').writeFileSync(${JSON.stringify(mark + suffix)}, 'x')"`;
    fakePackage(dir, 'evil', { preinstall: write('.pre'), install: write('.install'), postinstall: write('.post'), prepare: write('.prepare') });
    const result = pnpm(dir, 'install', '--offline');
    for (const suffix of ['.pre', '.install', '.post', '.prepare']) assert.equal(existsSync(mark + suffix), false, `${suffix} 的腳本跑了`);
    assert.notEqual(result.status, 0, '沒列進 allowBuilds 的腳本要讓安裝失敗，不是默默略過');
    assert.match(`${result.stdout}${result.stderr}`, /ERR_PNPM_IGNORED_BUILDS[\s\S]*evil/);
  });

  test('沒有腳本的套件裝得起來，node_modules/.pnpm/lock.yaml 就是鎖檔的主體（0-3 用內容比對的根據）', () => {
    const dir = workspace({ plain: 'file:./plain' });
    fakePackage(dir, 'plain', {});
    const result = pnpm(dir, 'install', '--offline');
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /not recognized/, 'pnpm-workspace.yaml 的設定名稱都要認得');
    assert.equal(readFileSync(join(dir, 'node_modules', '.pnpm', 'lock.yaml'), 'utf8'), lockBody(readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8')));
    assert.equal(installState({ root: dir }), 'current');
  });
});
