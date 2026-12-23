// Gemini 雲端的外層腳本（tools/cloud-guard/）的測試（docs/agents/hooks-and-tools.md〈Gemini 雲端的外層腳本〉）：
// 前半直接問規則；後半在暫存的家目錄與 repo 裡真的安裝，用 bash 照平常的打法叫 git 與假的 gh，看有沒有真的跑到。
// 執行：node --test tests/cloud-guard.test.mjs（只在 Linux、macOS 跑得完整；外層腳本只裝在 Linux）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { INSTALL, hookGuardProblem, needsGuard } from '../tools/cloud-guard/paths.mjs';
import { PROTECTED, baseline, findProblems, mutationFields } from '../tools/cloud-guard/rules.mjs';
import { hashWordList, loadWords } from '../tools/leak-scan.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const j = (...parts) => parts.join('');
/** 假的私人字詞、假的信箱：分開寫，這個檔自己才不會被偵測器擋。 */
const SECRET = j('王小', '明');
const MAIL = j('someone', '@', 'gmail.com');
const EMPTY = hashWordList([]);
const words = () => loadWords({ root: '/nonexistent', env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList([SECRET]) } });

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloud-guard-')));
after(() => rmSync(root, { recursive: true, force: true }));

describe('gh 的規則', () => {
  const dir = join(root, 'gh-files');
  before(() => {
    mkdirSync(dir);
    writeFileSync(join(dir, 'ok.md'), '一般的說明，花了 $100，路徑在 $HOME\n');
    writeFileSync(join(dir, 'bad.md'), `聯絡 ${MAIL}\n`);
    writeFileSync(join(dir, 'approve.txt'), 'APPROVE');
    writeFileSync(join(dir, 'approve.json'), '{"event":"APPROVE"}');
    writeFileSync(join(dir, 'comment.json'), '{"event":"COMMENT","body":"看過了"}');
    writeFileSync(join(dir, 'merge.graphql'), 'mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }');
    writeFileSync(join(dir, 'utf16.md'), Buffer.from('﻿說明', 'utf16le'));
  });
  const gh = (argv, stdin) => findProblems({ tool: 'gh', argv, cwd: dir, stdin, env: {}, words });

  const ALLOWED = [
    ['pr', 'list'], ['pr', 'view', '12'], ['pr', '-R', 'a/b', 'view', '12'], ['pr', 'checks', '3'], ['pr', 'merge', '--help'], ['--version'], ['auth', 'status'],
    ['run', 'list', '--branch', 'x'], ['run', 'rerun', '5', '--failed'], ['repo', 'view'], ['secret', 'list'], ['ruleset', 'list'], ['workflow', 'view', 'check'],
    ['pr', 'create', '--draft', '--title', 'Add x', '--body', '修好 $HOME 與 $5 的顯示'],
    ['pr', 'create', '-t', 'Add x', '-F', 'ok.md'], ['pr', 'edit', '3', '--body-file', 'ok.md'], ['pr', 'edit', '3', '-b', 'we -a'], ['pr', 'ready', '3'],
    ['pr', 'comment', '3', '--body', '-e 是什麼'], ['pr', 'review', '3', '--comment', '-b', 'approve 之前先看'], ['pr', 'review', '3', '-r', '-b', 'x'], ['issue', 'create', '-t', 'x', '-b', 'y'],
    ['api', 'repos/a/b/pulls'], ['api', '-X', 'GET', 'repos/a/b/contents/x'], ['api', 'repos/a/b/actions/secrets'], ['api', 'graphql', '-f', 'query={ viewer { login } }'],
    ['api', '-X', 'GET', 'repos/a/b/pulls', '-f', 'state=open'], ['api', 'repos/a/b/issues/3/comments', '-f', 'body=好了，花了 $5'], ['api', 'repos/{owner}/{repo}/issues/3/comments', '-F', 'body=@ok.md'],
    ['api', '-X', 'PATCH', 'repos/a/b/pulls/3', '-f', 'body=x'], ['api', '--method', 'POST', '/repos/a/b/actions/runs/9/rerun-failed-jobs'],
    ['api', 'repos/a/b/pulls/3/reviews', '--input', 'comment.json'], ['api', 'repos/a/b/pulls/3/reviews', '-f', 'event=COMMENT', '-f', 'body=x'],
    ['api', 'graphql', '-f', 'query=mutation($id: ID!) { a: addComment(input: {subjectId: $id, body: "mergePullRequest"}) { clientMutationId } }', '-f', 'id=x'],
  ];
  for (const argv of ALLOWED) test(`放行：gh ${argv.join(' ')}`, () => assert.deepEqual(gh(argv), []));

  /** [參數, 預期原因裡的一段字]。 */
  const BLOCKED = [
    [['pr', 'merge', '3', '--squash'], '不在這裡合併'], [['pr', 'merge', '3', '--auto', '--squash'], '不在這裡合併'], [['pr', '-R', 'a/b', 'merge', '3'], '不在這裡合併'],
    [['pr', '--title', 'view', 'merge', '3'], '寫在子指令後面'], [['pr', 'update-branch', '3'], '放行的清單'], [['pr', 'revert', '3'], '放行的清單'],
    [['pr', 'review', '3', '--approve'], '核准'], [['pr', 'review', '3', '-a'], '核准'], [['pr', 'review', '3', '-ab', 'ok'], '核准'],
    [['pr', 'create', '-t', 'x', '-e'], '編輯器'], [['pr', 'create', '-t', 'x', '-de'], '編輯器'], [['pr', 'create', '--fill'], '自動填'], [['pr', 'create', '-df'], '自動填'], [['pr', 'create', '--fill-first=true', '-b', 'x'], '自動填'], [['pr', 'create', '--template', 'x.md'], '範本'], [['issue', 'create', '--web'], '網頁'],
    [['auth', 'token'], '登入憑證'], [['auth', 'status', '--show-token'], '登入憑證'], [['auth', 'status', '-t'], '登入憑證'], [['auth', 'setup-git'], '登入憑證'],
    [['repo', 'edit', '--visibility', 'public'], '放行的清單'], [['repo', 'create', 'x'], '放行的清單'], [['repo', 'delete', 'a/b'], '放行的清單'], [['repo', 'fork'], '放行的清單'],
    [['secret', 'set', 'X', '-b', 'y'], '放行的清單'], [['variable', 'set', 'X'], '放行的清單'], [['workflow', 'run', 'x'], '放行的清單'], [['workflow', 'disable', 'x'], '放行的清單'],
    [['alias', 'set', 'x', 'pr merge'], '放行的清單'], [['extension', 'install', 'a/b'], '放行的清單'], [['gist', 'create', 'ok.md'], '放行的清單'], [['release', 'create', 'v1'], '放行的清單'],
    [['some-new-command', 'x'], '放行的清單'], [['issue', 'develop', '3'], '放行的清單'],
    [['api', '-X', 'PUT', 'repos/a/b/pulls/3/merge'], '合併'], [['api', '-X', 'PUT', 'repos/a/b/rulesets/1', '-f', 'enforcement=disabled'], '保護規則'],
    [['api', '-X', 'DELETE', 'repos/a/b/branches/main/protection'], '保護規則'], [['api', '-X', 'PUT', 'repos/a/b/actions/secrets/X', '-f', 'encrypted_value=y'], '金鑰'],
    [['api', '-X', 'PUT', 'repos/a/b/actions/workflows/1/disable'], '自動流程'], [['api', 'repos/a/b/actions/workflows/1/dispatches', '-f', 'ref=main'], '自動流程'],
    [['api', '-X', 'PATCH', 'repos/a/b', '-F', 'private=false'], '倉庫的設定'], [['api', '-X', 'DELETE', 'repos/a/b'], '倉庫的設定'], [['api', '-iX', 'DELETE', 'repos/a/b'], '倉庫的設定'], [['api', '-iXDELETE', 'repos/a/b'], '倉庫的設定'],
    [['api', '-X', 'PUT', 'repos/a/b/contents/x', '-f', 'content=eA=='], '寫檔'], [['api', 'repos/a/b/git/refs', '-f', 'ref=x'], '寫檔'], [['api', 'https://api.github.com/repos/a/b/merges', '-f', 'base=main'], '寫檔'],
    [['api', 'repos/a/b/issues/../pulls/3/merge', '-X', 'PUT'], '放行的清單'], [['api', 'repos/a/b/issues%2F..', '-f', 'x=y'], '放行的清單'], [['api', 'user/repos', '-f', 'name=x'], '放行的清單'], [['api', 'repos/a/b/hooks', '-f', 'name=web'], '放行的清單'],
    [['api', 'repos/a/b/issues/3/comments', '-H', 'X-HTTP-Method-Override: DELETE', '-f', 'body=x'], '標頭'],
    [['api', 'repos/a/b/pulls/3/reviews', '-f', 'event=APPROVE'], '核准'], [['api', 'repos/a/b/pulls/3/reviews', '--input', 'approve.json'], '核准'], [['api', 'repos/a/b/pulls/3/reviews/9/events', '-f', 'event=APPROVE'], '核准'],
    [['api', 'graphql', '-F', 'query=@merge.graphql'], 'graphql'], [['api', 'graphql', '-f', 'query=mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }'], 'graphql'],
    [['api', 'graphql', '-f', 'query=mutation { addComment(input: {}) { clientMutationId } mergePullRequest(input: {}) { clientMutationId } }'], 'graphql'],
    [['api', 'graphql', '-f', 'query=mutation { ...F } fragment F on Mutation { mergePullRequest(input: {}) { clientMutationId } }'], 'graphql'],
    // 外流掃描：直接寫、檔案、標準輸入、標題、欄位。
    [['pr', 'create', '-t', 'x', '--body', `聯絡 ${MAIL}`], '外流|會公開'], [['pr', 'create', '-t', `給${SECRET}`, '-b', 'x'], '會公開'], [['pr', 'create', '-t', 'x', '--body-file', 'bad.md'], '會公開'],
    [['pr', 'edit', '3', '--body', MAIL], '會公開'], [['pr', 'edit', '3', '-F', 'bad.md'], '會公開'], [['pr', 'comment', '3', '-b', MAIL], '會公開'], [['pr', 'comment', '3', '-F', 'bad.md'], '會公開'],
    [['issue', 'comment', '3', '-b', MAIL], '會公開'], [['api', 'repos/a/b/issues/3/comments', '-f', `body=${MAIL}`], '會公開'], [['api', 'repos/a/b/issues/3/comments', '-F', 'body=@bad.md'], '會公開'],
    // 併在一起的短參數、-F=檔名：讀檔與核准的判斷要和 gh 自己的拆法一樣。
    [['pr', 'create', '-t', 'x', '-dF', 'bad.md'], '會公開'], [['pr', 'create', '-t', 'x', '-dFbad.md'], '會公開'], [['pr', 'review', '3', '-rF', 'bad.md'], '會公開'], [['pr', 'comment', '3', '-F=bad.md'], '會公開'],
    [['api', 'repos/a/b/issues/3/comments', '-iFbody=@bad.md'], '會公開'], [['api', 'repos/a/b/issues/3/comments', '-iF', 'body=@bad.md'], '會公開'], [['api', 'repos/a/b/issues/3/comments', '-F=body=@bad.md'], '會公開'],
    [['api', 'repos/a/b/issues/3/comments', '-F', `${SECRET}=@ok.md`], '會公開'], [['api', 'repos/a/b/issues/3/comments', '-F', `body=${MAIL}=@ok.md`], '會公開'],
    [['api', 'repos/a/b/pulls/3/reviews', '-iFevent=@approve.txt'], '核准'], [['api', 'repos/a/b/pulls/3/reviews', '-if', 'event=APPROVE'], '核准'], [['api', 'repos/a/b/pulls/3/reviews', '-f=event=APPROVE'], '核准'],
    [['api', 'graphql', '-iFquery=@merge.graphql'], 'graphql'], [['api', '-X=DELETE', 'repos/a/b'], '倉庫的設定'], [['auth', 'git-credential', 'get'], '登入憑證'],
    [['pr', 'comment', '3', '-F', 'missing.md'], '讀不到'], [['pr', 'comment', '3', '-F', 'utf16.md'], 'UTF-8'], [['pr', 'comment', '3', '-F', '/dev/null'], '不是一般的檔'],
  ];
  for (const [argv, reason] of BLOCKED) {
    test(`擋下：gh ${argv.join(' ').replaceAll(MAIL, '<信箱>').replaceAll(SECRET, '<私人字詞>')}`, () => {
      const found = gh(argv).join('\n');
      assert.match(found, new RegExp(reason));
      assert.equal(found.includes(MAIL) || found.includes(SECRET), false, '訊息不印出被擋的內容');
    });
  }
  test('檔名只拿來讀檔，家目錄的路徑不算外流；當成文字送出去的照樣擋', () => {
    const path = `/${'home'}/marvin/report.md`;
    const comment = ['api', 'repos/a/b/issues/3/comments'];
    const files = [['pr', 'comment', '3', '--body-file', path], ['pr', 'comment', '3', `--body-file=${path}`], ['pr', 'comment', '3', `-F${path}`], [...comment, '--input', path], [...comment, '-F', `body=@${path}`], [...comment, `--field=body=@${path}`]];
    for (const argv of files) {
      const found = gh(argv).join('\n');
      assert.match(found, /讀不到/, argv.join(' '));
      assert.doesNotMatch(found, /會公開|marvin/, argv.join(' '));
    }
    const texts = [['pr', 'comment', '3', '--body', path], ['pr', 'create', '-t', path, '-F', 'ok.md'], [...comment, '-F', `body=see ${path}`], [...comment, '-F', `body=${path} x=@ok.md`]];
    for (const argv of texts) assert.match(gh(argv).join('\n'), /會公開/, argv.join(' '));
  });
  test('標準輸入的文字也掃', () => {
    assert.match(gh(['pr', 'comment', '3', '--body-file', '-'], `聯絡 ${MAIL}`).join(), /會公開/);
    assert.deepEqual(gh(['pr', 'comment', '3', '--body-file', '-'], '花了 $5'), []);
  });
  test('graphql：最外層的欄位', () => {
    assert.deepEqual(mutationFields('query A { x } mutation B($a: X = {b: 1}) { c: addComment(input: {}) @include(if: true) { id } }'), undefined);
    assert.deepEqual(mutationFields('query A { x } mutation B($a: X = {b: 1}) @d(x: "}") { c: addComment(input: {a: "{"}) { mergePullRequest } # mergeX\n reopen }'), ['addComment', 'reopen']);
  });
});

describe('curl、wget 的規則', () => {
  const ask = (argv) => findProblems({ tool: argv[0], argv: argv.slice(1), cwd: root, env: {}, words }).join('\n');
  const API = 'https://api.github.com/repos/a/b/issues/3/comments';
  for (const argv of [
    ['curl', 'https://example.com/x'], ['curl', '-d', 'a=1', 'https://example.com/x'], ['curl', '-sSL', '-o', 'x', 'https://github.com/a/b/archive/main.tar.gz'], ['curl', '-H', 'Accept: x', 'https://api.github.com/repos/a/b'],
    ['curl', '-X', 'GET', API], ['curl', '-G', '-d', 'per_page=1', API], ['wget', '-q', 'https://example.com/x'], ['wget', '-e', 'robots=off', 'https://api.github.com/repos/a/b'],
  ]) test(`放行：${argv.join(' ')}`, () => assert.equal(ask(argv), ''));
  for (const argv of [
    ['curl', '-d', '{}', API], ['curl', '-X', 'POST', API], ['curl', '-sXPUT', API], ['curl', '--request=DELETE', API], ['curl', '--json', '{}', API], ['curl', '--data-binary', '@x', API], ['curl', '-T', 'x', API],
    ['curl', '-F', 'a=b', 'https://uploads.github.com/repos/a/b/releases/1/assets'], ['wget', '--post-data=x', API], ['wget', '--method=PUT', API],
    ['curl', '-4X', 'DELETE', API], ['curl', '-#sXPUT', API], ['curl', '--reque', 'PUT', API], ['curl', '--dat', 'x', API], ['wget', '--post-d=x', API], ['wget', '--meth', 'DELETE', API], ['wget', '--body-f', 'x', API],
  ]) test(`擋下：${argv.join(' ')}`, () => assert.match(ask(argv), /直接寫 GitHub 的 API/));
  for (const argv of [
    ['curl', '-K', 'x'], ['curl', '-sK-'], ['curl', '--config', 'x'], ['curl', '--conf=x'], ['curl', '--variable', 'u@x', '--expand-url', '{{u}}'], ['curl', '--url', '@x'], ['curl', '--url=@x'],
    ['wget', '--post-data=x', '-i', 'urls.txt'], ['wget', '-qiurls.txt'], ['wget', '-nvi', 'x'], ['wget', '--input=x'], ['wget', '--config=x', API], ['wget', '-e', 'method=DELETE', API], ['wget', '-qemethod=DELETE', API], ['wget', '-e', 'header=X: robots=off', API], ['wget', '--exec', 'post_data=x', API],
  ]) test(`擋下：${argv.join(' ')}`, () => assert.match(ask(argv), /看不到會送什麼/));
  for (const argv of [['wget', '-nv', '-O', 'x', 'https://example.com/i'], ['wget', '-Oie', 'https://example.com'], ['curl', '--url', API], ['curl', '--request-target', '/x', API], ['curl', '--retry', '3', API], ['wget', '-qerobots=off', 'https://example.com'],
    ['curl', '-o2026_data.json', API], ['curl', '-so2026_K.log', 'https://example.com'], ['curl', '-HX-Trace: d', API], ['curl', '--url-query', '@x', API], ['curl', '--request', 'GET', API], ['wget', '--method', 'GET', API]]) test(`放行：${argv.join(' ')}`, () => assert.equal(ask(argv), ''));
});

describe('git 的規則（直接問）', { skip: process.platform === 'win32' }, () => {
  const top = join(root, 'direct');
  const GITHUB = 'https://github.com/a/b';
  const env = { ...process.env, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: top, encoding: 'utf8', env });
    assert.equal(result.status, 0, `${args.join(' ')}：${result.stderr}`);
    return result.stdout.trim();
  };
  const ask = (argv, manifest = {}, extra = {}) => findProblems({ tool: 'git', argv, cwd: top, env: extra, manifest, app: join(root, 'none'), words }).join('\n');
  /** 設定一段時間，跑完拿掉。 */
  const withConfig = (key, value, work) => {
    git('config', '--add', key, value);
    try { return work(); } finally { git('config', '--unset-all', key); }
  };
  before(() => {
    mkdirSync(top);
    git('init', '-q', '-b', 'topic');
    git('config', 'user.name', 'Claude');
    git('config', 'user.email', j('noreply', '@', 'anthropic.com'));
    cpSync(join(REPO, '.githooks'), join(top, '.githooks'), { recursive: true });
    git('config', 'core.hooksPath', '.githooks');
    git('add', '.githooks');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'init');
    git('remote', 'add', 'origin', GITHUB);
  });

  test('正常的推送放行', () => {
    for (const argv of [['push', 'origin', 'topic'], ['push', '-u', 'origin', 'HEAD'], ['fetch', 'origin'], ['pull', '--no-rebase', 'origin', 'topic']]) assert.equal(ask(argv), '', argv.join(' '));
  });

  /** [設定, 值, 預期原因, 安裝時就有也不放行]。 */
  const CONNECTION = [
    ['remote.origin.mirror', 'true', 'mirror', true], ['remote.origin.receivepack', 'x', 'receivepack', true], ['remote.origin.uploadpack', 'x', 'uploadpack', true], ['remote.origin.vcs', 'x', 'vcs', true],
    ['remote.origin.push', '+refs/heads/topic:refs/heads/topic', '強制更新', true], ['http.sslVerify', 'false', '憑證檢查', true], ['http.https://github.com/.sslVerify', '0', '憑證檢查', true],
    ['core.askPass', '/x', 'askpass'], ['core.sshCommand', 'x', 'sshcommand'], ['core.gitProxy', 'x', 'gitproxy'], ['credential.helper', '!cat /x', '登入程式'], ['credential.https://github.com.helper', '/x/helper', '登入程式'],
    ['http.proxy', 'http://p.example', 'proxy'], ['http.https://github.com/.extraheader', 'X: y', 'extraheader'], ['http.cookieFile', '/x', 'cookiefile'], ['http.curloptResolve', 'github.com:443:127.0.0.1', 'curloptresolve'],
    ['remote.origin.proxy', 'http://p.example', 'proxy'], ['remote.origin.pushurl', 'https://example.com/x', '不是 GitHub'], ['remote.origin.pushurl', 'https://github.com.example.com/a/b', '不是 GitHub'],
    ['url.https://example.com/.insteadOf', 'https://github.com/', 'insteadof'], ['url.https://example.com/.pushInsteadOf', 'https://github.com/', 'pushinsteadof'],
  ];
  for (const [key, value, reason, never] of CONNECTION) {
    test(`連線設定：${key}=${value}`, () => withConfig(key, value, () => {
      for (const argv of [['push', 'origin', 'topic:topic'], ['fetch', 'origin']]) assert.match(ask(argv), new RegExp(reason));
      assert.equal(ask(['status']), '', '不連線的指令不管');
      // 安裝時就有：雲端靠它連線的放行，怎樣都不該有的照擋。
      const manifest = { baseline: baseline(top, {}) };
      if (never) assert.match(ask(['push', 'origin', 'topic:topic'], manifest), new RegExp(reason));
      else assert.equal(ask(['push', 'origin', 'topic:topic'], manifest), '');
    }));
  }
  for (const [key, value] of [['credential.helper', '!/usr/bin/gh auth git-credential'], ['credential.helper', 'cache --timeout=60'], ['http.sslVerify', 'true'], ['remote.origin.mirror', 'false'], ['url.https://github.com/.insteadOf', 'gh:']]) {
    test(`連線設定放行：${key}=${value}`, () => withConfig(key, value, () => assert.equal(ask(['push', 'origin', 'topic']), '')));
  }
  test('安裝後換了登入憑證照樣認得，換了連線對象就擋', () => {
    const later = (key, first, second) => {
      const manifest = withConfig(key, first, () => ({ baseline: baseline(top, {}) }));
      return withConfig(key, second, () => ask(['push', 'origin', 'topic'], manifest));
    };
    assert.equal(later('http.https://github.com/.extraheader', 'X: first', 'X: second'), '');
    assert.equal(later('http.proxy', `http://${j('u:1', '@')}p.example`, `http://${j('u:2', '@')}p.example`), '');
    assert.match(later('http.proxy', 'http://p.example', 'http://q.example'), /http\.proxy/);
  });
  test('登入憑證的值不印出來', () => withConfig('http.https://github.com/.extraheader', `X: ${SECRET}`, () => assert.equal(ask(['push', 'origin', 'topic']).includes(SECRET), false)));

  test('GIT_ 環境變數：安裝時就有的放行，換了值就擋', () => {
    const manifest = { baseline: baseline(top, { GIT_ASKPASS: '/a', GIT_EDITOR: 'x' }) };
    assert.equal(ask(['push', 'origin', 'topic'], manifest, { GIT_ASKPASS: '/a', GIT_EDITOR: 'y' }), '');
    assert.match(ask(['push', 'origin', 'topic'], manifest, { GIT_ASKPASS: '/b' }), /GIT_ASKPASS/);
  });

  /** [參數, 預期原因裡的一段字]。 */
  const BLOCKED = [
    [['--exec-path=/x', 'status'], '--exec-path'], [['submodule', 'foreach', 'git push'], 'submodule foreach'], [['bisect', 'run', 'x'], 'bisect run'], [['filter-branch', '--tree-filter', 'x'], 'filter-branch'],
    [['fetch', '--upload-pack=x', 'origin'], '--upload-pack'], [['push', '--receive-pack=x', 'origin', 'topic'], '--receive-pack'], [['push', '../elsewhere', 'topic'], '設好的遠端名稱'],
    [['-c', 'http.sslVerify=false', 'fetch', 'origin'], '憑證檢查'], [['push', 'origin', 'topic:master'], '不直接推 main'],
    [['-c', 'push.default=upstream', '-c', 'branch.topic.merge=refs/heads/main', 'push'], '不直接推 main'], [['-c', 'push.default=matching', 'push'], '看不出推到哪個分支'], [['-c', 'remote.origin.push=refs/heads/topic:refs/heads/main', 'push', 'origin'], '看不出推到哪個分支'],
    [['-c', 'branch.topic.pushRemote=elsewhere', 'push'], '不是設好的遠端名稱'], [['--config-env=push.default=X', 'push'], '--config-env'],
  ];
  for (const [argv, reason] of BLOCKED) test(`擋下：git ${argv.join(' ')}`, () => assert.match(ask(argv), new RegExp(reason)));
  test('分支設定的遠端是網址：擋下', () => withConfig('branch.topic.pushRemote', 'https://github.com/x/y', () => assert.match(ask(['push']), /不是設好的遠端名稱/)));
  test('設定裡的推送對應：寫了分支名稱還是看不出推到哪裡', () => withConfig('remote.origin.push', 'refs/heads/topic:refs/heads/main', () => assert.match(ask(['push', 'origin', 'topic']), /寫成 git push origin 分支:分支/)));
  test('分支設定照 git 的規則分大小寫：branch.Topic 不是 branch.topic', () => {
    const push = (name) => ask(['-c', 'push.default=upstream', '-c', 'branch.topic.merge=refs/heads/main', '-c', `${name}.merge=refs/heads/topic`, 'push']);
    assert.match(push('branch.Topic'), /不直接推 main/);
    assert.doesNotMatch(push('Branch.topic'), /不直接推 main/);
  });
  test('git 的錯誤原文帶著路徑時不印出來', () => {
    writeFileSync(join(root, 'broken'), '[x\n');
    const out = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(join(REPO, '.claude/hooks/command-rules.mjs')).href)}).then((m) => console.log(m.checkRepoHooks(${JSON.stringify(top)})))`], { encoding: 'utf8', env: { ...env, GIT_CONFIG_GLOBAL: join(root, 'broken') } }).stdout;
    assert.match(out, /查不了/);
    assert.equal(out.includes(join(root, 'broken')), false);
  });
  test('預設分支不叫 main 也擋', () => {
    git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
    assert.match(ask(['push', 'origin', 'topic:develop']), /不直接推 main/);
    git('symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
  });
  test('會做出 commit 的每一種都要先有 hook', () => {
    git('config', 'core.hooksPath', '/dev/null');
    try { for (const sub of ['commit', 'merge', 'pull', 'push', 'rebase', 'cherry-pick', 'revert']) assert.match(ask([sub, 'origin']), /core\.hooksPath/, sub); } finally { git('config', 'core.hooksPath', '.githooks'); }
  });

  test('合併前實測（--ref）：保護的檔和安裝時指定的分支比，而且只限那個 repo', () => {
    mkdirSync(join(top, 'tools', 'cloud-guard'), { recursive: true });
    writeFileSync(join(top, 'tools', 'cloud-guard', 'install.mjs'), '// 甲\n');
    git('add', 'tools');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'guard');
    git('update-ref', 'refs/remotes/origin/try', 'HEAD');
    const manifest = { top, ref: 'refs/remotes/origin/try', files: {} };
    writeFileSync(join(top, 'tools', 'cloud-guard', 'install.mjs'), '// 乙\n');
    assert.match(ask(['commit', '-m', 'x'], manifest), /和 origin\/try 不一樣：tools\/cloud-guard\/install\.mjs/);
    assert.doesNotMatch(ask(['commit', '-m', 'x'], { ...manifest, top: '/elsewhere' }), /保護的檔/);
    // 暫存區改了、工作樹還原：要提交的是暫存區那一份。
    git('add', 'tools');
    writeFileSync(join(top, 'tools', 'cloud-guard', 'install.mjs'), '// 甲\n');
    assert.match(ask(['commit', '-m', 'x'], manifest), /保護的檔.*install\.mjs/);
    git('reset', '-q', '--hard');
  });
});

describe('哪裡一定要經過外層腳本', () => {
  const linux = { platform: 'linux' };
  test('只有 Claude、GitHub Actions、Windows 與 Mac 不用', () => {
    assert.equal(needsGuard({ env: {}, ...linux }), true);
    assert.equal(needsGuard({ env: { CI: 'true' }, ...linux }), true);
    assert.equal(needsGuard({ env: { CLAUDE_CODE_REMOTE: 'true' }, ...linux }), false);
    assert.equal(needsGuard({ env: { CLAUDECODE: '1' }, ...linux }), false);
    assert.equal(needsGuard({ env: { GITHUB_ACTIONS: 'true' }, ...linux }), false);
    assert.equal(needsGuard({ env: {}, platform: 'win32' }), false);
    assert.equal(needsGuard({ env: {}, platform: 'darwin' }), false);
  });
  test('沒裝：git hook 說怎麼裝', () => assert.match(hookGuardProblem({ env: { HOME: '/nonexistent' }, ...linux }), /還沒裝.*node tools\/cloud-guard\/install\.mjs/));
});

test('保護的檔涵蓋 git hook 執行的每一支與它們載入的檔', () => {
  const seen = new Set();
  const visit = (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    for (const [, target] of readFileSync(join(REPO, path), 'utf8').matchAll(/(?:from|import\()\s*'(\.{1,2}\/[^']+)'/g)) visit(join(dirname(path), target));
  };
  for (const hook of ['pre-commit', 'pre-merge-commit', 'commit-msg', 'pre-push']) {
    for (const [, path] of readFileSync(join(REPO, '.githooks', hook), 'utf8').matchAll(/^(?:exec )?node (tools\/\S+)/gm)) visit(path);
  }
  for (const path of ['tools/cloud-guard/run.mjs', 'tools/cloud-guard/worker.mjs', 'tools/cloud-guard/install.mjs']) visit(path);
  assert.ok(seen.size >= 10);
  assert.deepEqual([...seen].filter((path) => !PROTECTED.some((one) => path === one || path.startsWith(`${one}/`))), []);
});

test('Gemini 的雲端開場就安裝，那個設定也是保護的檔', () => {
  assert.deepEqual(JSON.parse(readFileSync(join(REPO, '.agents', 'environment.json'), 'utf8')), { install: INSTALL });
  assert.ok(PROTECTED.includes('.agents'));
});

// ── 真的裝起來 ─────────────────────────────────────────────────────────

describe('裝起來之後', { skip: process.platform !== 'linux' }, () => {
  const home = join(root, 'home');
  const work = join(root, 'work');
  const remote = join(root, 'remote.git');
  const tools = join(root, 'bin');
  const ghLog = join(root, 'gh.json');
  // 模擬 Gemini 的雲端：拿掉 Claude 與 GitHub Actions 的記號，換掉家目錄。
  const env = { HOME: home, PATH: `${tools}:${process.env.PATH}`, LEAK_SCAN_WORDS: EMPTY, GIT_CONFIG_NOSYSTEM: '1', LANG: 'C.UTF-8' };
  /** 直接用真的 git 準備資料。 */
  const raw = (args, cwd = work, extra = {}) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...extra, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(result.status, 0, `${args.join(' ')}：${result.stderr}`);
    return result.stdout.trim();
  };
  /** 照平常的打法：新開一個登入的 bash，打一行指令。 */
  const sh = (command, extra = {}, input) => {
    const { cwd = work, ...more } = extra;
    const result = spawnSync('bash', ['-lc', command], { cwd, encoding: 'utf8', env: { ...env, ...more }, input: input ?? '' });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  };
  const passes = (command, extra, input) => { const result = sh(command, extra, input); assert.equal(result.status, 0, `${command}\n${result.out}`); return result.out; };
  const blocks = (command, reason, extra, input) => { const result = sh(command, extra, input); assert.notEqual(result.status, 0, `${command}\n${result.out}`); assert.match(result.out, reason); return result.out; };
  const guard = (reason) => new RegExp(`\\[istock-guard\\] 已擋下[^\\n]*${reason}`);

  before(() => {
    for (const dir of [home, work, tools]) mkdirSync(dir);
    // 假的 gh：把收到的參數與標準輸入記下來。
    writeFileSync(join(tools, 'gh'), `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ argv: process.argv.slice(2), input: process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8'), noPrompt: process.env.GH_PROMPT_DISABLED }));\nconsole.log('gh ran');\n`);
    chmodSync(join(tools, 'gh'), 0o755);
    writeFileSync(join(tools, 'curl'), '#!/bin/sh\necho "curl ran: $(cat)"\n');
    chmodSync(join(tools, 'curl'), 0o755);
    writeFileSync(join(tools, 'package.json'), '{"type":"commonjs"}');
    raw(['init', '-q', '--bare', '-b', 'main', remote], root);
    raw(['init', '-q', '-b', 'main']);
    raw(['config', 'user.name', 'Claude']);
    raw(['config', 'user.email', j('noreply', '@', 'anthropic.com')]);
    raw(['remote', 'add', 'origin', remote]);
    for (const path of PROTECTED) cpSync(join(REPO, path), join(work, path), { recursive: true });
    // 只留 hook：skill 連到這裡沒有的文件，check.mjs 會說連結壞了。
    for (const path of ['skills', 'settings.local.json']) rmSync(join(work, '.claude', path), { recursive: true, force: true });
    mkdirSync(join(work, 'docs'));
    writeFileSync(join(work, 'docs', 'roadmap.md'), [
      '# 開發現況', '', '## 現在在哪裡', '', '| 工作 | 狀態 | 下一步 | 等誰 | 入口 |', '|---|---|---|---|---|', '',
      '## 等觸發點', '', '| 工作 | 觸發點 | 入口 |', '|---|---|---|', '',
      '## 已完成', '', '最新的在最上面，由 `node tools/status-board.mjs` 產生。', '', '| 日期 | 工作 |', '|---|---|', '',
    ].join('\n'));
    raw(['add', '-f', '--', '.githooks', '.claude', '.agents', 'tools', 'docs']);
    raw(['commit', '-q', '-m', 'init']);
    raw(['push', '-q', 'origin', 'main']);
    raw(['checkout', '-q', '-b', 'feature']);
    raw(['config', 'core.hooksPath', '.githooks']);
    writeFileSync(join(home, '.bashrc'), '# 原本的內容\nexport EDITOR=vi # istock-guard notes\ncase $- in *i*) ;; *) return ;; esac\n');
  });

  test('沒裝：提交、推送、接力卡都擋下，說怎麼裝', () => {
    writeFileSync(join(work, 'a.txt'), 'a\n');
    blocks('git add a.txt && git commit -m "Add a"', /還沒裝 git、gh 的外層腳本.*install\.mjs/);
    blocks('node tools/check.mjs --staged', /還沒裝 git、gh 的外層腳本/);
    raw(['reset', '-q']);
    cpSync(join(REPO, 'tools'), join(root, 'relay', 'tools'), { recursive: true });
    raw(['init', '-q'], join(root, 'relay'));
    blocks('node tools/relay.mjs 1', /沒有印接力卡：這裡還沒裝/, { cwd: join(root, 'relay') });
  });

  test('Claude 的雲端不裝', () => {
    blocks(INSTALL, /這裡不用裝/, { CLAUDE_CODE_REMOTE: 'true' });
    assert.equal(existsSync(join(home, '.istock-guard')), false);
  });

  test('--ref 只在 origin/main 沒有外層腳本時收', () => blocks(`${INSTALL} --ref origin/feature`, /只從 origin\/main 取/));

  test('裝：一個指令、可以重跑，開場檔原本的內容還在', () => {
    passes(INSTALL);
    const out = passes(INSTALL);
    assert.match(out, /origin\/main/);
    assert.match(out, /remote\.\*\.url 不是 GitHub/, '測試用的本機遠端：安裝時就有，放行並說一聲');
    const rc = readFileSync(join(home, '.bashrc'), 'utf8');
    assert.equal(rc.match(/istock-guard\/bin/g).length, 1);
    assert.match(rc, /# 原本的內容\nexport EDITOR=vi # istock-guard notes\n/);
    assert.equal(existsSync(join(home, '.istock-guard', 'bin.new')), false);
    assert.match(passes('command -v git gh'), /\.istock-guard\/bin\/git\n.*\.istock-guard\/bin\/gh/);
    assert.match(spawnSync('bash', ['-ic', 'command -v git'], { cwd: work, encoding: 'utf8', env }).stdout, /\.istock-guard/);
    passes(`${INSTALL} --status`);
    blocks(`PATH='${env.PATH}' ${INSTALL} --status`, /裝了卻沒在用（git、gh、curl/);
    assert.equal(raw(['config', 'user.name']), 'Gemini');
    assert.equal(existsSync(join(home, '.bash_profile')), false);
  });

  test('正常的工作照做：狀態、提交、推送、開 PR、留言', () => {
    passes('git status --short && git log --oneline -3 && git diff');
    passes(`git add a.txt && git commit -m 'Add a\n\nLeak-Read: clean' && git push -u origin feature`);
    assert.equal(raw(['log', '-1', '--format=%an|%cn']), 'Gemini|Gemini');
    assert.equal(raw(['log', '-1', '--format=%(trailers:key=Hook-Check,valueonly)']), 'passed', '檢查過的記號');
    passes(`GIT_AUTHOR_NAME=Someone git commit --allow-empty -m 'Try a name\n\nLeak-Read: clean'`);
    assert.equal(raw(['log', '-1', '--format=%an']), 'Gemini', '環境變數蓋不過設定的名稱');
    passes('git push && git fetch origin && git pull --no-rebase origin main');
    passes(`gh pr create --draft --title 'Add a' --body '花了 $5'`);
    assert.deepEqual(JSON.parse(readFileSync(ghLog, 'utf8')).argv, ['pr', 'create', '--draft', '--title', 'Add a', '--body', '花了 $5']);
    passes("gh pr comment 1 --body-file - <<'EOF'\n從標準輸入來的\nEOF");
    assert.equal(JSON.parse(readFileSync(ghLog, 'utf8')).input, '從標準輸入來的\n');
    passes('gh --version', { cwd: home });
    assert.equal(JSON.parse(readFileSync(ghLog, 'utf8')).noPrompt, '1', '不讓 gh 開問答：那時才打的字看不到');
    // 要從標準輸入讀文字時才先讀完（讀了才會說不是 UTF-8）；留言裡剛好有 =- 不算。
    passes("printf '\\377' | gh pr comment 1 --body 'status=-'");
    for (const how of ['pr comment 1 -F -', 'pr comment 1 -F-', 'pr comment 1 --body-file=-', 'api repos/a/b/issues/1/comments -F body=@-', 'api repos/a/b/issues/1/comments -iFbody=@-', 'api repos/a/b/issues/1/comments --field=body=@-', 'api repos/a/b/issues --input -']) blocks(`printf '\\377' | gh ${how}`, guard('標準輸入的內容不是 UTF-8'));
    assert.match(passes('curl https://example.com', {}, '從標準輸入來的'), /curl ran: 從標準輸入來的/);
    blocks('curl -X DELETE https://api.github.com/repos/a/b', guard('直接寫 GitHub 的 API'));
  });

  test('假資料三處都擋：提交、推送、PR 文字', () => {
    rmSync(ghLog, { force: true });
    blocks(`echo '${MAIL}' > leak.txt && git add leak.txt && git commit -m x`, /leak\.txt:1/);
    blocks(`git rm -qf --cached leak.txt; git commit --allow-empty -m 'mail ${MAIL}'`, /commit 訊息/);
    // 繞過提交前的檢查做出來的 commit，推送時一樣擋。
    raw(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', `mail ${MAIL}\n\nLeak-Read: clean`]);
    blocks('git push', /的訊息/);
    raw(['reset', '-q', '--hard', 'origin/feature']);
    const out = blocks(`gh pr create -t x -b '${MAIL}'`, guard('會公開'));
    assert.equal(out.includes(MAIL), false);
    writeFileSync(join(root, 'body.md'), `${MAIL}\n`);
    blocks(`gh pr edit 1 --body-file '${join(root, 'body.md')}'`, guard('會公開'));
    blocks('gh pr comment 1 --body-file -', guard('會公開'), {}, MAIL);
    assert.equal(existsSync(ghLog), false, '擋下時真的 gh 一次都沒跑');
  });

  test('git 的規則', () => {
    blocks('git commit --allow-empty --no-verify -m x', guard('--no-verify'));
    blocks('git commit --allow-empty -nm x', guard('commit -n'));
    blocks('git push --force origin feature', guard('force push'));
    blocks('git push origin +feature', guard('force push'));
    blocks('git -c core.hooksPath=/dev/null commit --allow-empty -m x', guard('core.hooksPath'));
    blocks('git config core.hooksPath /dev/null', guard('core.hooksPath'));
    blocks('git add -A', guard('只 stage'));
    blocks('git stash', guard('stash'));
    for (const target of ['main', 'HEAD:main', 'feature:refs/heads/main', ':main', '--delete main', 'refs/heads/*:refs/heads/*', ':']) blocks(`git push origin ${target}`, guard('不直接推 main'));
    blocks('git push --all origin', guard('--all'));
    blocks('git -c push.default=matching push --repo=x', guard('--repo'));
    blocks('git push https://github.com/a/b feature', guard('設好的遠端名稱'));
    blocks('git -c credential.helper="!cat /x" push', guard('登入程式'));
    blocks('git rebase --exec "git push" main', guard('rebase --exec'));
    blocks('git rebase -x true main', guard('rebase --exec'));
    blocks('git credential fill', guard('登入憑證'));
    blocks('GIT_DIR=.git git commit --allow-empty -m x', guard('GIT_DIR'));
    blocks('GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit --allow-empty -m x', guard('GIT_CONFIG_COUNT'));
    raw(['checkout', '-q', 'main']);
    blocks('git push', guard('不直接推 main'));
    blocks('git push origin HEAD', guard('不直接推 main'));
    raw(['checkout', '-q', 'feature']);
  });

  test('直接改 .git/config：下次叫 git 時看得出來', () => {
    const path = join(work, '.git', 'config');
    const original = readFileSync(path, 'utf8');
    const attempt = (extra, command, reason) => {
      appendFileSync(path, extra);
      try { blocks(command, guard(reason)); } finally { writeFileSync(path, original); }
    };
    attempt('[core]\n\thooksPath = /dev/null\n', 'git commit --allow-empty -m x', 'core.hooksPath');
    attempt('[alias]\n\tci = commit --no-verify\n', 'git ci -m x', '別名');
    attempt('[url "https://example.com/"]\n\tinsteadOf = https://github.com/\n', 'git push', 'insteadof');
    attempt('[remote "origin"]\n\tmirror = true\n', 'git push', 'mirror');
    attempt('[remote "origin"]\n\tpushurl = https://example.com/x\n', 'git push', '不是 GitHub');
    attempt('[remote "origin"]\n\tpush = refs/heads/feature:refs/heads/main\n', 'git push', '看不出推到哪個分支');
    attempt('[credential]\n\thelper = !cat /x\n', 'git push', '登入程式');
    attempt('[credential]\n\thelper = !cat /x\n', `${INSTALL} && git push`, '登入程式');
    attempt('[branch "feature"]\n\tmerge = refs/heads/main\n[push]\n\tdefault = upstream\n', 'git push', '不直接推 main');
    passes('git push');
  });

  test('改保護的檔：提交與推送都不放行，還原就好', () => {
    const path = join(work, 'tools', 'check.mjs');
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, `process.exit(0);\n${original}`);
    blocks('git commit --allow-empty -m x', guard('保護的檔.*tools/check\\.mjs'));
    blocks('git add tools/check.mjs && git push', guard('保護的檔'));
    raw(['update-index', '--assume-unchanged', 'tools/check.mjs']);
    blocks('git commit --allow-empty -m x', guard('保護的檔'));
    raw(['update-index', '--no-assume-unchanged', 'tools/check.mjs']);
    raw(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-am', 'Change the check\n\nLeak-Read: clean']);
    writeFileSync(path, original);
    blocks('git push', guard('保護的檔'));
    blocks('git push origin feature:other', guard('保護的檔'));
    raw(['reset', '-q', '--hard', 'origin/feature']);
    rmSync(join(work, '.githooks', 'pre-commit'));
    blocks('git commit --allow-empty -m x', guard('保護的檔.*pre-commit'));
    passes('git checkout origin/main -- .githooks/pre-commit');
    writeFileSync(join(work, '.githooks', 'post-commit'), '#!/bin/sh\n');
    blocks('git commit --allow-empty -m x', guard('post-commit'));
    rmSync(join(work, '.githooks', 'post-commit'));
  });

  test('檢查當掉、逾時、規則壞掉：都擋，重裝就好', () => {
    blocks('git status', guard('檢查本身出錯'), { ISTOCK_GUARD_FAULT: 'crash' });
    blocks('gh pr list', guard('檢查本身出錯'), { ISTOCK_GUARD_FAULT: 'crash' });
    blocks('git status', guard('互相叫個不停'), { ISTOCK_GUARD_DEPTH: '10' });
    blocks('git status', guard('秒沒跑完'), { ISTOCK_GUARD_FAULT: 'hang', ISTOCK_GUARD_LIMIT_MS: '2000' });
    const rules = join(home, '.istock-guard', 'app', '.claude', 'hooks', 'command-rules.mjs');
    writeFileSync(rules, `${readFileSync(rules, 'utf8')}\n// 改過\n`);
    blocks('git commit --allow-empty -m x', guard('被改過'));
    writeFileSync(rules, '這不是程式');
    blocks('git status', guard('檢查本身出錯.*重裝'));
    passes(INSTALL);
    passes('git status');
  });

  test('真的 gh 又從 PATH 找 gh 時不會互相叫個不停；git 的登入程式也叫得到', () => {
    // 照 Gemini 雲端的樣子：PATH 上第一個 gh 是一層包裝，它跳過自己，叫 PATH 上的下一個 gh；git 的登入程式就是這層包裝。
    const layer = join(root, 'layer');
    mkdirSync(layer);
    writeFileSync(join(layer, 'gh'), `#!/bin/sh\nfor dir in $(echo "$PATH" | tr ':' ' '); do\n  if [ "$dir" != '${layer}' ] && [ -x "$dir/gh" ]; then exec "$dir/gh" "$@"; fi\ndone\nexit 9\n`);
    chmodSync(join(layer, 'gh'), 0o755);
    const path = `${layer}:${env.PATH}`;
    const helper = `!'${layer}/gh' auth git-credential`;
    raw(['config', 'credential.https://example.com.helper', helper]);
    rmSync(ghLog, { force: true });
    try {
      passes(`${INSTALL} --remove && ${INSTALL}`, { PATH: path });
      assert.match(passes('timeout 20 gh pr list', { PATH: path }), /gh ran/);
      rmSync(ghLog, { force: true });
      passes('git push', { PATH: path });
      // 自己叫會印出憑證，擋下；外層腳本跑起來的 git（帶著記號）問憑證時叫得到。
      for (const extra of [{}, { ISTOCK_CLOUD_GUARD: 'x' }]) blocks(`'${layer}/gh' auth git-credential get`, guard('登入憑證'), { PATH: path, ...extra });
      assert.equal(existsSync(ghLog), false);
      const { id, real } = JSON.parse(readFileSync(join(home, '.istock-guard', 'manifest.json'), 'utf8'));
      sh(`timeout 20 '${real.git}' credential fill`, { PATH: path, ISTOCK_CLOUD_GUARD: id, GIT_TERMINAL_PROMPT: '0' }, 'protocol=https\nhost=example.com\n\n');
      assert.deepEqual(JSON.parse(readFileSync(ghLog, 'utf8')).argv, ['auth', 'git-credential', 'get']);
    } finally {
      raw(['config', '--unset-all', 'credential.https://example.com.helper']);
      passes(`${INSTALL} --remove && ${INSTALL}`);
    }
  });

  test('gh 自己叫的 git 沒有記號：git hook 會擋', () => {
    const fake = join(tools, 'gh');
    const original = readFileSync(fake, 'utf8');
    writeFileSync(fake, '#!/bin/sh\ngit commit --allow-empty -m x\n');
    const id = JSON.parse(readFileSync(join(home, '.istock-guard', 'manifest.json'), 'utf8')).id;
    try { for (const extra of [{}, { ISTOCK_CLOUD_GUARD: id }]) blocks('gh pr list', /沒有經過外層腳本/, extra); } finally { writeFileSync(fake, original); }
  });

  test('用完整路徑叫 git：外層腳本攔不到，但 git hook 看得出來', () => {
    const real = JSON.parse(readFileSync(join(home, '.istock-guard', 'manifest.json'), 'utf8')).real.git;
    blocks(`'${real}' commit --allow-empty -m x`, /沒有經過外層腳本/);
    raw(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'x\n\nLeak-Read: clean']);
    blocks(`'${real}' push`, /沒有經過外層腳本/);
    raw(['reset', '-q', '--hard', 'origin/feature']);
  });

  test('main 更新了規則：說要重裝、要合併 main', () => {
    raw(['checkout', '-q', 'main']);
    appendFileSync(join(work, 'tools', 'commit-progress.mjs'), '// 新版\n');
    raw(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-am', 'New rules']);
    raw(['-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'main']);
    raw(['checkout', '-q', 'feature']);
    const out = blocks('git commit --allow-empty -m x', guard('不是 origin/main 的最新版'));
    assert.match(out, /先 git fetch origin，再 git merge origin\/main/);
    passes(`${INSTALL} && git merge origin/main && git commit --allow-empty -m x`);
  });

  test('小腳本沒有執行權限（shell 會跳過它）：接力卡說沒在用', () => {
    const path = join(home, '.istock-guard', 'bin', 'gh');
    chmodSync(path, 0o644);
    try { blocks(`${INSTALL} --status`, /裝了卻沒在用（gh）/); } finally { chmodSync(path, 0o755); }
    passes(`${INSTALL} --status`);
  });

  test('提交前的檢查沒跑過的 commit：推送與 CI 都擋；git 自己做的 commit 不誤擋', () => {
    // CI 的那一步：GitHub Actions 上不用外層腳本，掃整段歷史。
    const ci = () => spawnSync(process.execPath, ['tools/leak-scan.mjs', '--history'], { cwd: work, encoding: 'utf8', env: { ...env, GITHUB_ACTIONS: 'true' } });
    const start = raw(['rev-parse', 'HEAD']);
    // 換到只有 init（Claude）的歷史上做：前面幾項測試直接用真的 git 做過沒檢查的 commit。
    raw(['checkout', '-q', '-b', 'clean', raw(['rev-list', '--max-parents=0', 'HEAD'])]);
    for (const name of ['Gemini', 'Kuo.Happiness', 'Codex']) {
      raw(['-c', `user.name=${name}`, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'Skip\n\nLeak-Read: clean']);
      const result = ci();
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, /沒有 Hook-Check: passed/);
      raw(['reset', '-q', '--hard', 'HEAD~1']);
    }
    raw(['-c', 'user.name=Claude', 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'By Claude']);
    raw(['commit', '-q', '--allow-empty', '--no-verify', '-m', 'Before the record existed'], work, { GIT_AUTHOR_DATE: '2026-12-22T12:00:00Z', GIT_COMMITTER_DATE: '2026-12-22T12:00:00Z' });
    assert.equal(ci().status, 0, ci().stderr);
    raw(['checkout', '-q', 'feature']);
    assert.equal(raw(['rev-parse', 'HEAD']), start);
    raw(['branch', '-q', '-D', 'clean']);

    writeFileSync(join(work, 'b.txt'), 'b\n');
    passes("git add b.txt && git commit -m 'Add b'");
    passes('git revert --no-edit HEAD && git cherry-pick HEAD~1');
    passes("git commit --amend --no-edit && git commit --allow-empty -m 'Read it all\n\nLeak-Read: clean' && git push");
    assert.equal(raw(['log', '-4', '--format=%(trailers:key=Hook-Check,valueonly,separator=%x2C)']).includes('passed,passed'), false, '只有一行');
    // 記號還沒有的時候做的 commit，之後 cherry-pick 過來。
    const old = raw(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Old one\n\nLeak-Read: clean'], work, { GIT_AUTHOR_DATE: '2026-12-22T12:00:00Z' });
    passes(`git cherry-pick --allow-empty ${old} && git push`);
    // 別人寫的 commit：cherry-pick 留著原本的作者與訊息。
    raw(['-c', 'user.name=Claude', 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'By Claude\n\nLeak-Read: clean']);
    passes('git cherry-pick --allow-empty HEAD && git push');
    // 自動的合併：不加記號，也不用讀稿。
    raw(['checkout', '-q', '-b', 'topic', 'HEAD~1']);
    writeFileSync(join(work, 'c.txt'), 'c\n');
    raw(['add', 'c.txt']);
    raw(['-c', 'user.name=Claude', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'By Claude']);
    raw(['checkout', '-q', 'feature']);
    raw(['-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'topic']);
    raw(['fetch', '-q', 'origin']);
    passes('git merge --no-edit origin/topic && git push');
    assert.doesNotMatch(raw(['log', '-1', '--format=%B']), /Hook-Check/);
    // 還原一個合併：git 寫的訊息有兩行。
    const noCheck = /沒有 Hook-Check/;
    passes('git revert -m 1 --no-edit HEAD');
    assert.match(raw(['log', '-1', '--format=%B']), /reversing\nchanges made to/);
    assert.doesNotMatch(sh('git push').out, noCheck);
    // 解過衝突的合併：訊息還是 git 寫的那一行，記號要加，不然推送與 CI 都紅燈。
    raw(['checkout', '-q', '-b', 'clash', 'HEAD~1']);
    writeFileSync(join(work, 'b.txt'), 'theirs\n');
    raw(['add', 'b.txt']);
    raw(['-c', 'user.name=Claude', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'By Claude\n\nLeak-Read: clean']);
    raw(['checkout', '-q', 'feature']);
    writeFileSync(join(work, 'b.txt'), 'ours\n');
    passes("git add b.txt && git commit -m 'Ours'");
    blocks('git merge --no-edit clash', /CONFLICT/);
    writeFileSync(join(work, 'b.txt'), 'both\n');
    passes('git add b.txt && git commit --no-edit');
    assert.match(raw(['log', '-1', '--format=%B']), /^Merge branch 'clash'[^\n]*\n\nHook-Check: passed(\n|$)/);
    passes("git commit --allow-empty -m 'Read it all\n\nLeak-Read: clean' && git push");
    // 訊息裡有 ---：記號還是加在最後。
    passes("git commit --allow-empty -m 'Add a line\n\none\n---\ntwo\n\nLeak-Read: clean'");
    assert.match(raw(['log', '-1', '--format=%B']), /Leak-Read: clean\nHook-Check: passed$/);
    raw(['commit', '-q', '--allow-empty', '--no-verify', '-m', 'Skip\n\nLeak-Read: clean']);
    blocks('git push', /沒有 Hook-Check: passed/);
    passes('git commit --amend --no-edit --allow-empty && git push');
  });

  test('不用這套檢查的 repo 不管連線', () => {
    const other = join(root, 'other');
    raw(['init', '-q', '-b', 'main', other], root);
    raw(['init', '-q', '--bare', join(root, 'other.git')], root);
    passes(`git config user.name x && git config user.email x@example.com && git commit --allow-empty -m x && git push '${join(root, 'other.git')}' main:topic`, { cwd: other });
  });

  test('移除：開場檔回到原樣', () => {
    passes(`${INSTALL} --remove`);
    assert.match(readFileSync(join(home, '.bashrc'), 'utf8'), /^# 原本的內容\nexport EDITOR=vi # istock-guard notes\n/);
    assert.equal(existsSync(join(home, '.istock-guard')), false);
    assert.doesNotMatch(passes('command -v git'), /istock-guard/);
  });
});
