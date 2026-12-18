// 專案總覽（tools/project-dashboard/build.mjs，docs/decisions/D-006.md）的測試。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { featureValue, inline, liveFrom, main, parseFeatureMap, progressOf, renderLive, renderPage } from '../tools/project-dashboard/build.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));

const SAMPLE = `# 範例專案

說明文字不讀。

## 里程碑

| 編號 | 里程碑 | 完成的樣子 | 狀態 | 入口 |
|---|---|---|---|---|
| M1 | 第一步 | 做到了就看得出來 | 進行中 | [規格](tasks/a.md) |
| M2 | 第二步 | 也看得出來 | 未開始 | — |

## 甲群組

甲群組的說明，
接到第二行。

| 功能 | 狀態 | 里程碑 | 進度 | 說明 |
|---|---|---|---|---|
| 做完的 | 已完成 | M1 | — | |
| 做一半的 | 進行中 | M1 | 1/4 | 有 \\| 直線 |
| 沒寫步數的 | 進行中 | M1 | — | — |
| 還沒做的 | 未開始 | M2 | 0/3 | |

### 三級標題不讀

## 乙群組

| 功能 | 狀態 | 里程碑 | 進度 | 說明 |
|---|---|---|---|---|
| 點子 | 構想 | — | — | |
| 先不做 | 擱置 | — | — | |
`;

const withRows = (rows) => `# 專案\n\n## 里程碑\n\n| 編號 | 里程碑 | 完成的樣子 | 狀態 | 入口 |\n|---|---|---|---|---|\n| M1 | 一 | 結果 | 進行中 | — |\n\n## 群組\n\n| 功能 | 狀態 | 里程碑 | 進度 | 說明 |\n|---|---|---|---|---|\n${rows.join('\n')}\n`;

test('讀得出標題、里程碑、群組、說明與每一列', () => {
  const map = parseFeatureMap(SAMPLE);
  assert.deepEqual(map.problems, []);
  assert.equal(map.title, '範例專案');
  assert.deepEqual(map.milestones.map((m) => [m.id, m.status, m.link]), [['M1', '進行中', '[規格](tasks/a.md)'], ['M2', '未開始', '']]);
  assert.deepEqual(map.groups.map((g) => g.name), ['甲群組', '乙群組']);
  assert.equal(map.groups[0].description, '甲群組的說明， 接到第二行。');
  const [done, half, noSteps, todo] = map.groups[0].features;
  assert.equal(done.milestone, 'M1');
  assert.deepEqual(half.progress, { done: 1, total: 4 });
  assert.equal(half.note, '有 | 直線');
  assert.equal(noSteps.note, '');
  assert.deepEqual(todo.progress, { done: 0, total: 3 });
});

test('進度：已完成 1、進行中照步數（沒寫算 0）、未開始 0；構想與擱置不算；整數算、無條件捨去', () => {
  const map = parseFeatureMap(SAMPLE);
  const [done, half, noSteps, todo] = map.groups[0].features;
  assert.deepEqual([done, half, noSteps, todo].map(featureValue), [[1, 1], [1, 4], [0, 1], [0, 1]]);
  assert.deepEqual(map.groups[1].features.map(featureValue), [null, null]);
  // (1 + 0.25 + 0 + 0) / 4 = 31.25% → 31
  assert.deepEqual(progressOf(map.groups.flatMap((g) => g.features)), { percent: 31, counted: 4, done: 1 });
  assert.equal(progressOf(map.groups[1].features).percent, null);
  assert.equal(progressOf([]).percent, null);
  const make = (doneCount, total) => Array.from({ length: total }, (_, k) => ({ status: k < doneCount ? '已完成' : '未開始' }));
  // 無條件捨去：2/3 是 66（四捨五入會是 67）。
  assert.equal(progressOf(make(2, 3)).percent, 66);
  // 剛好整除時浮點數會少 1：50 項完成 29 項是 58、100 項完成 29／57／58 項是 29／57／58。
  assert.equal(progressOf(make(29, 50)).percent, 58);
  for (const n of [29, 57, 58]) assert.equal(progressOf(make(n, 100)).percent, n);
  assert.equal(progressOf([{ status: '進行中', progress: { done: 29, total: 50 } }]).percent, 58);
  // 12 項：已完成 6、4/8、1/10、其餘未開始 → (6 + 0.5 + 0.1) / 12 = 55%
  const mixed = [...make(6, 6), { status: '進行中', progress: { done: 4, total: 8 } }, { status: '進行中', progress: { done: 1, total: 10 } }, ...make(0, 4)];
  assert.equal(progressOf(mixed).percent, 55);
  // 整類：n 項完成 k 項，和整數的答案逐一比對。
  for (let n = 1; n <= 200; n++) for (let k = 0; k <= n; k++) assert.equal(progressOf(make(k, n)).percent, Math.floor((k * 100) / n), `${k}/${n}`);
});

test('格式不對的都報出來，帶行號', () => {
  const cases = [
    [['| 甲 | 做完了 | — | — | |'], /狀態「做完了」不認得/],
    [['| 甲 | 進行中 | M9 | — | |'], /里程碑「M9」不在/],
    [['| 甲 | 構想 | M1 | — | |'], /不排進里程碑/],
    [['| 甲 | 進行中 | — | 5/3 | |'], /完成的不能比全部多/],
    [['| 甲 | 進行中 | — | 一半 | |'], /要寫成「完成的步數\/全部的步數」/],
    [['| 甲 | 已完成 | — | 2/3 | |'], /已完成的進度要是 3\/3/],
    [['| 甲 | 未開始 | — | 1/3 | |'], /未開始的進度要是 0\/3/],
    [['| 甲 | 擱置 | — | 0/3 | |'], /不寫進度/],
    [['| 甲 | 進行中 | — | 0/0 | |'], /全部至少 1 步/],
    [['| 甲 | 進行中 | — | 1234567/9999999 | |'], /各最多 6 位數/],
    [['| 甲 | 進行中 |  | — | |'], /里程碑欄不能空/],
    [['| 甲 | 進行中 | — | — |'], /要 5 欄/],
    [['| 甲 | 進行中 | — | — | |', '| 甲 | 未開始 | — | — | |'], /重複/],
    [['|  | 進行中 | — | — | |'], /名稱不能空/],
  ];
  for (const [rows, pattern] of cases) {
    const { problems } = parseFeatureMap(withRows(rows));
    assert.ok(problems.some((p) => pattern.test(p)), `${rows.join(' / ')} → ${problems.join('；')}`);
    assert.ok(problems.every((p) => /^第 \d+ 行：/.test(p)), problems.join('；'));
  }
});

test('結構不對的也報', () => {
  const problems = (text) => parseFeatureMap(text).problems.join('\n');
  const ok = withRows(['| 甲 | 未開始 | — | — | |']);
  assert.equal(problems(ok), '');
  const cases = [
    ['# 甲\n\n## 群組\n\n| 名稱 | 狀態 |\n|---|---|\n', /表頭要是/],
    ['# 甲\n\n## 群組\n\n| 功能 | 狀態 | 里程碑 | 進度 | 說明 |\n|---|---|---|---|---|\n| 甲 | 未開始 | — | — | |\n', /少了〈里程碑〉/],
    [`${ok}\n## 空的\n\n只有文字\n`, /第 \d+ 行：群組〈空的〉沒有功能表/],
    [withRows(['| 甲 | 進行中 | M1 | — | |']).replace('| 結果 | 進行中 |', '| 結果 | 已完成 |'), /標了已完成，裡面還有沒完成的功能/],
    [withRows(['| 甲 | 進行中 | M1 | — | |']).replace('| 結果 | 進行中 |', '| 結果 | 未開始 |'), /標了未開始，裡面已經有開工或完成的功能/],
    ['沒有標題\n', /少了一級標題/],
    [ok.replace('| M1 | 一 |', '| 1M | 一 |'), /要以英文字母開頭/],
    [`${ok}\n# 第二個\n`, /只能有一個一級標題/],
    [`${ok}\n## 里程碑\n`, /〈里程碑〉只能有一節/],
    [`${ok}\n## 群組\n\n| 功能 | 狀態 | 里程碑 | 進度 | 說明 |\n|---|---|---|---|---|\n| 乙 | 未開始 | — | — | |\n`, /群組〈群組〉重複/],
    [ok.replace('|---|---|---|---|---|\n| 甲', '| 甲'), /表頭下一行要是分隔線/],
    [ok.replace('| M1 | 一 | 結果 | 進行中 | — |', '| M1 | 一 | 結果 | 進行中 |'), /里程碑的表要 5 欄/],
    [ok.replace('| M1 | 一 | 結果 | 進行中 | — |', '| M1 | 一 | 結果 | 進行中 | — |\n| M1 | 二 | 結果 | 未開始 | — |'), /編號「M1」重複/],
    [ok.replace('| M1 | 一 | 結果 |', '| M1 |  | 結果 |'), /里程碑的名稱不能空/],
    [ok.replace('| M1 | 一 | 結果 |', '| M1 | 一 |  |'), /「完成的樣子」不能空/],
    [ok.replace('| 結果 | 進行中 |', '| 結果 | 做完了 |'), /里程碑的狀態「做完了」不認得/],
    [`${ok}\n| 功能 | 狀態 | 里程碑 | 進度 | 說明 |\n|---|---|---|---|---|\n| 乙 | 未開始 | — | — | |\n`, /只能有一張表/],
    [`| 功能 | 狀態 | 里程碑 | 進度 | 說明 |\n|---|---|---|---|---|\n| 乙 | 未開始 | — | — | |\n\n${ok}`, /表格要放在〈里程碑〉或某個群組的二級標題底下/],
    ['# 專案\n\n## 里程碑\n\n| 編號 | 里程碑 | 完成的樣子 | 狀態 | 入口 |\n|---|---|---|---|---|\n| M1 | 一 | 結果 | 進行中 | — |\n', /至少要有一個群組/],
    [`## 群組\n\n${ok}`, /二級標題要寫在它後面/],
    [`${ok}\n## 空表\n\n| 功能 | 狀態 | 里程碑 | 進度 | 說明 |\n|---|---|---|---|---|\n`, /〈空表〉的表沒有任何功能/],
  ];
  for (const [text, pattern] of cases) assert.match(problems(text), pattern, text);
});

test('說明欄：文字一律跳脫；只認 http(s) 與 repo 裡的相對連結', () => {
  const options = { repoUrl: 'https://github.com/o/r/blob/main', sourceDir: 'docs' };
  assert.equal(inline('<script>alert(1)</script> & "x"', options), '&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;x&quot;');
  assert.equal(inline('[規格](tasks/a.md#第-1-段)', options), '<a href="https://github.com/o/r/blob/main/docs/tasks/a.md#%E7%AC%AC-1-%E6%AE%B5">規格</a>');
  assert.equal(inline('[外面](https://example.com/a?b=1&c=2)', options), '<a href="https://example.com/a?b=1&amp;c=2">外面</a>');
  assert.doesNotMatch(inline('[壞的](javascript:alert)', options), /href/);
  assert.doesNotMatch(inline('[壞的](data:text/html,x)', options), /href/);
  assert.doesNotMatch(inline('[跳出 repo](../../etc/passwd)', options), /href/);
  assert.doesNotMatch(inline('[同一頁](#a)', options), /href/);
  assert.equal(inline('[沒有網址](tasks/a.md)', { sourceDir: 'docs' }), '沒有網址');
  assert.equal(inline('`a<b` 與 **粗**', options), '<code>a&lt;b</code> 與 <strong>粗</strong>');
  assert.equal(inline('[<b>](https://x.test/"onmouseover=)', options), '<a href="https://x.test/&quot;onmouseover=">&lt;b&gt;</a>');
});

const INJECT = ['<img src=x onerror=1> **b** <svg onload=1> [x](https://ok.test/a) <i>', '<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', "' onmouseover='x", '</style><script>x</script>', '<!--', ']]>', '&lt;script&gt;', '`<b>`', '**<i>**', '[x](javascript:alert(1))', '[x](data:text/html,<b>)', '[x](//evil.test/a)', '[x](https://ok.test/"><svg onload=1>)', '[x](../../../etc/passwd)', '<svg/onload=alert(1)>', '\u00a0x\u00a0', '{{ x }}', '${x}'];
const TAGS = new Set(['!doctype', 'html', 'head', 'meta', 'title', 'style', 'body', 'main', 'h1', 'h2', 'div', 'section', 'span', 'svg', 'rect', 'article', 'p', 'details', 'summary', 'ul', 'li', 'a', 'code', 'strong', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'button', 'footer', 'script']);
const ATTRS = new Set(['html', 'lang', 'charset', 'name', 'content', 'http-equiv', 'class', 'viewbox', 'preserveaspectratio', 'aria-hidden', 'width', 'height', 'rx', 'open', 'data-status', 'data-filter', 'aria-pressed', 'type', 'role', 'aria-label', 'id', 'href']);

test('網頁的每個欄位塞注入字串：只有白名單的標籤與屬性、連結只有 https、script 與 style 各一個', () => {
  for (const bad of INJECT) {
    const t = bad.replaceAll('|', '\\|');
    const text = `# ${t}\n\n## 里程碑\n\n| 編號 | 里程碑 | 完成的樣子 | 狀態 | 入口 |\n|---|---|---|---|---|\n| M1 | ${t} | ${t} | 進行中 | ${t} |\n\n## ${t}\n\n${t}\n\n| 功能 | 狀態 | 里程碑 | 進度 | 說明 |\n|---|---|---|---|---|\n| ${t} | 進行中 | M1 | 1/2 | ${t} |\n| 乙 | 未開始 | — | — | ${t} |\n`;
    const map = parseFeatureMap(text);
    assert.deepEqual(map.problems, [], bad);
    for (const repoUrl of ['', 'https://github.com/o/r/blob/main']) {
      const work = [{ title: bad, status: bad, next: bad, who: bad }];
      const item = { name: bad, path: bad, description: bad, runsOn: [bad], offers: [bad, bad], needs: [bad], uses: [bad] };
      const modules = [{ title: bad, where: bad, module: false, note: bad, items: [item] }, { title: bad, where: '', module: true, note: '', items: [item, item] }];
      const html = renderPage(map, { work, modules, builtAt: bad, commit: bad, repoUrl, sourceDir: 'docs' });
      assert.match(html, /<h2>模組地圖<\/h2>/);
      const body = html.replace(/<style>[\s\S]*?<\/style>/, '<style></style>').replace(/<script>[\s\S]*?<\/script>/, '<script></script>');
      for (const tag of body.match(/<[^>]*>/g)) {
        const name = /^<\/?([!a-zA-Z][\w-]*)/.exec(tag)?.[1]?.toLowerCase();
        assert.ok(name && TAGS.has(name), `${bad}：不認得的標籤 ${tag}`);
        const attrs = tag.replace(/^<\/?[!\w-]+/, '').replace(/"[^"]*"/g, '""');
        for (const [, attr] of attrs.matchAll(/([^\s=/>]+)(?:=""|(?=[\s/>]))/g)) assert.ok(ATTRS.has(attr.toLowerCase()), `${bad}：不認得的屬性 ${attr} 在 ${tag}`);
        assert.doesNotMatch(attrs, /=(?!"")/, `${bad}：屬性的值沒有引號 ${tag}`);
      }
      for (const [, href] of body.matchAll(/href="([^"]*)"/g)) assert.match(href, /^https:\/\/(ok\.test|github\.com\/o\/r\/blob\/main\/docs)\//, `${bad}：${href}`);
      assert.equal(html.match(/<script/g).length, 1);
      assert.equal(html.match(/<style/g).length, 1);
    }
  }
});

test('網頁：CSP 整串、noindex、不送 referrer、不載入外部的檔、沒有行內 style 屬性', () => {
  const html = renderPage(parseFeatureMap(SAMPLE), { builtAt: '2026-12-01T00:00:00Z', commit: 'abcdef1234567' });
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  const sha = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.equal(csp, `default-src 'none'; style-src ${sha(style)}; script-src ${sha(script)}; img-src 'none'; base-uri 'none'; form-action 'none'`);
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.doesNotMatch(html, /\b(src|href)="(https?:)?\/\//, '不載入外部的檔');
  assert.doesNotMatch(html, /\sstyle="/, '沒有行內的 style 屬性（CSP 不准）');
  assert.match(html, /commit abcdef1/);
  assert.match(html, />31%</);
});

test('main：--check 只檢查；產生的網頁不含工作樹路徑；不收帶帳號的網址；不讀 git remote', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-'));
  try {
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'feature-map.md'), SAMPLE);
    const quiet = { GITHUB_SERVER_URL: '', GITHUB_REPOSITORY: '' };
    assert.equal(await main(['--check'], root, quiet), 0);
    assert.equal(await main(['--out', 'site'], root, { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_REF_NAME: 'main', GITHUB_SHA: '1234567890' }), 0);
    const html = readFileSync(join(root, 'site', 'index.html'), 'utf8');
    assert.match(html, /href="https:\/\/github\.com\/o\/r\/blob\/main\/docs\/tasks\/a\.md"/);
    assert.ok(!html.includes(root), '網頁裡不能有本機的路徑');
    // 帶帳號的網址用 URL 組，不直接寫出來（提交前的檢查把它當信箱）。
    const withAccount = new URL('https://github.com/o/r');
    withAccount.username = 'user';
    withAccount.password = 'token';
    assert.equal(await main(['--repo-url', withAccount.href], root, quiet), 2);
    assert.equal(await main(['--repo-url', 'http://github.com/o/r'], root, quiet), 2);
    assert.equal(await main(['--nope'], root, quiet), 2);
    assert.equal(await main(['--out'], root, quiet), 2);
    assert.equal(await main(['--check', '--out', 'checked'], root, quiet), 0);
    assert.ok(!existsSync(join(root, 'checked')), '--check 不寫檔');
    assert.equal(await main(['--out', 'x'], root, { GITHUB_SERVER_URL: 'http://github.com', GITHUB_REPOSITORY: 'o/r' }), 2);
    // 分支名稱帶 @、#、/：逐段編碼，照樣產生，網址裡沒有 @。
    for (const name of ['a@b', 'fix-#12', 'a/b']) {
      assert.equal(await main(['--out', 'ref'], root, { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_REF_NAME: name }), 0, name);
      const page = readFileSync(join(root, 'ref', 'index.html'), 'utf8');
      assert.ok(page.includes(`href="https://github.com/o/r/blob/${name.split('/').map(encodeURIComponent).join('/')}/docs/tasks/a.md"`), name);
    }
    // 功能地圖不在 repo 裡：拒絕。repo 裡的檔用絕對路徑也行，連結照樣從 repo 的根目錄算、不帶出本機路徑。
    writeFileSync(join(root, '..', `${basename(root)}-outside.md`), SAMPLE);
    try {
      for (const source of ['../outside.md', 'docs/../../outside.md', join(root, '..', `${basename(root)}-outside.md`)]) {
        assert.equal(await main(['--source', source, '--out', 'abs'], root, quiet), 2, source);
      }
    } finally {
      rmSync(join(root, '..', `${basename(root)}-outside.md`), { force: true });
    }
    assert.equal(await main(['--source', join(root, 'docs', 'feature-map.md'), '--out', 'abs', '--repo-url', 'https://github.com/o/r/blob/main'], root, quiet), 0);
    const absolute = readFileSync(join(root, 'abs', 'index.html'), 'utf8');
    assert.ok(!absolute.includes(root), '網頁裡不能有本機的路徑');
    assert.match(absolute, /href="https:\/\/github\.com\/o\/r\/blob\/main\/docs\/tasks\/a\.md"/);
    assert.equal(await main(['--source', './docs/feature-map.md', '--out', 'dot', '--repo-url', 'https://github.com/o/r/blob/main'], root, quiet), 0);
    assert.match(readFileSync(join(root, 'dot', 'index.html'), 'utf8'), /href="https:\/\/github\.com\/o\/r\/blob\/main\/docs\/tasks\/a\.md"/);
    writeFileSync(join(root, 'docs', 'feature-map.md'), withRows(['| 甲 | 不知道 | — | — | |']));
    assert.equal(await main(['--check'], root, quiet), 1);
    assert.equal(await main(['--source', 'docs/none.md', '--check'], root, quiet), 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.doesNotMatch(readFileSync(join(REPO, 'tools', 'project-dashboard', 'build.mjs'), 'utf8'), /'remote'|get-url|remote\.origin/, '不讀 git remote 的網址');
});

test('repo 的功能地圖格式正確', async () => {
  assert.deepEqual(parseFeatureMap(readFileSync(join(REPO, 'docs', 'feature-map.md'), 'utf8')).problems, []);
});

test('「正在做的工作」讀入口的狀態行，連結換成從功能地圖出發', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-work-'));
  try {
    mkdirSync(join(root, 'docs', 'tasks'), { recursive: true });
    writeFileSync(join(root, 'docs', 'feature-map.md'), SAMPLE);
    writeFileSync(join(root, 'docs', 'tasks', 'x.md'), '# 某件 <工作>\n\n狀態：實作中｜下一步：照[規格](../plans/y.md#第-1-段)做｜等誰：AI\n');
    writeFileSync(join(root, 'docs', 'tasks', 'done.md'), '# 結案的工作\n\n狀態：已合併｜完成：好了｜等誰：—\n');
    assert.equal(await main(['--out', 'site', '--repo-url', 'https://github.com/o/r/blob/main'], root, { GITHUB_SERVER_URL: '', GITHUB_REPOSITORY: '' }), 0);
    const html = readFileSync(join(root, 'site', 'index.html'), 'utf8');
    assert.match(html, /<td>某件 &lt;工作&gt;<\/td><td>實作中<\/td><td>照<a href="https:\/\/github\.com\/o\/r\/blob\/main\/docs\/plans\/y\.md#[^"]+">規格<\/a>做<\/td><td>AI<\/td>/);
    assert.doesNotMatch(html, /結案的工作/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Pages 的 workflow：只在 main 的 push 與台北白天到半夜的排程跑、權限剛好、有環境、action 固定到雜湊、每個 job 有時限', () => {
  const workflow = readFileSync(join(REPO, '.github', 'workflows', 'pages.yml'), 'utf8');
  const code = workflow.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  // 觸發條件整段比對：push 到 main，加上台北 08:00～24:00 每 30 分鐘的排程（空行也算進來，空一行再加的觸發條件一樣擋）。
  const on = code.slice(code.indexOf('\non:\n') + 1, code.indexOf('\npermissions:')).replace(/\n+$/, '').replace(/\n\s*\n/g, '\n');
  assert.equal(on, "on:\n  push:\n    branches: [main]\n  schedule:\n    - cron: '7,37 0-15 * * *'\n    - cron: '7 16 * * *'");
  assert.deepEqual(code.match(/^[\w-]+(?=:)/gm), ['name', 'on', 'permissions', 'concurrency', 'jobs']);
  assert.doesNotMatch(code, /pull_request_target|pull_request:|workflow_dispatch|workflow_run|workflow_call|repository_dispatch|issue|release/);
  // 權限：workflow 層什麼都不給；build 只讀（repo 的內容與 PR 列表）；deploy 只寫 Pages。整份只有這三處 permissions。
  assert.equal(code.match(/permissions:/g).length, 3);
  assert.match(code, /^permissions: \{\}$/m);
  assert.match(code, /^concurrency:\n {2}group: pages\n {2}cancel-in-progress: false\n/m);
  const jobs = Object.fromEntries(code.slice(code.indexOf('\njobs:\n') + 7).split(/^ {2}(?=[\w-]+:$)/m).filter(Boolean).map((block) => [block.slice(0, block.indexOf(':')), block]));
  assert.deepEqual(Object.keys(jobs), ['build', 'deploy']);
  for (const [name, block] of Object.entries(jobs)) assert.match(block, /^ {4}timeout-minutes: \d+$/m, name);
  assert.match(jobs.build, /^ {4}permissions:\n {6}contents: read\n {6}pull-requests: read\n {4}steps:/m);
  assert.match(jobs.deploy, /^ {4}permissions:\n {6}pages: write\n {6}id-token: write\n {4}environment:\n {6}name: github-pages\n/m);
  assert.match(jobs.deploy, /^ {4}needs: build$/m);
  assert.doesNotMatch(jobs.deploy, /checkout|run:/, '發佈的 job 不拿 repo 的程式來跑');
  // 只准用到這幾個 action，都固定到 commit 的雜湊。
  const uses = code.match(/uses: \S+/g).map((line) => line.slice('uses: '.length));
  assert.deepEqual(uses.map((u) => u.replace(/@.*/, '')), ['actions/checkout', 'actions/upload-pages-artifact', 'actions/deploy-pages']);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u);
  assert.match(jobs.build, /persist-credentials: false/);
  // 表達式只准兩個：build 給 gh 的只讀權杖（放在 env，不進 run 的文字）、deploy 的網址；run 裡用 ${{ github.event… }} 是腳本注入的寫法。
  assert.deepEqual(code.match(/\$\{\{[^}]*\}\}/g), ['${{ github.token }}', '${{ steps.deployment.outputs.page_url }}']);
  assert.match(jobs.build, /run: node tools\/project-dashboard\/build\.mjs [^\n]*--live\n {8}env:\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\n/);
  assert.match(jobs.build, /fetch-depth: 0/, '算決定編號要完整的歷史');
  assert.doesNotMatch(code, /continue-on-error|secrets\.|if:/);
});

test('main：--icon 把 repo 裡的 .svg 複製成 favicon.svg，網頁連過去、CSP 的 img-src 只放寬到同一個網站；沒給就維持 none', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-icon-'));
  try {
    mkdirSync(join(root, 'docs'));
    mkdirSync(join(root, 'art'));
    writeFileSync(join(root, 'docs', 'feature-map.md'), SAMPLE);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n';
    writeFileSync(join(root, 'art', 'mark.svg'), svg);
    writeFileSync(join(root, 'art', 'mark.png'), 'x');
    const quiet = { GITHUB_SERVER_URL: '', GITHUB_REPOSITORY: '' };
    assert.equal(await main(['--out', 'site', '--icon', 'art/mark.svg'], root, quiet), 0);
    const html = readFileSync(join(root, 'site', 'index.html'), 'utf8');
    assert.equal(readFileSync(join(root, 'site', 'favicon.svg'), 'utf8'), svg);
    assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="favicon\.svg">/);
    assert.match(html, /img-src 'self'; base-uri/);

    assert.equal(await main(['--out', 'plain'], root, quiet), 0);
    const plain = readFileSync(join(root, 'plain', 'index.html'), 'utf8');
    assert.doesNotMatch(plain, /rel="icon"/);
    assert.match(plain, /img-src 'none'; base-uri/);
    assert.equal(existsSync(join(root, 'plain', 'favicon.svg')), false);

    const outside = mkdtempSync(join(tmpdir(), 'dashboard-outside-'));
    try {
      writeFileSync(join(outside, 'x.svg'), svg);
      for (const bad of [join(outside, 'x.svg'), '../x.svg', 'art/mark.png']) {
        assert.equal(await main(['--out', 'bad', '--icon', bad], root, quiet), 2, bad);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    assert.equal(await main(['--out', 'bad', '--icon', 'art/none.svg'], root, quiet), 1);
    assert.equal(existsSync(join(root, 'bad')), false, '圖示不對就不寫任何檔');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('已完成的收進「已完成 N 項」、點了才展開；沒完成的直接列出；長說明只露開頭', () => {
  const long = `很長的說明${'字'.repeat(200)}，有 [連結](tasks/a.md) 與 \`程式碼\` <b>`;
  const text = withRows([
    '| 做完甲 | 已完成 | M1 | — | 短的 |',
    `| 做完乙 | 已完成 | M1 | — | ${long} |`,
    `| 做一半 | 進行中 | M1 | 1/2 | ${long} |`,
    '| 還沒做 | 未開始 | — | — | 短的 |',
  ]);
  const map = parseFeatureMap(text);
  assert.deepEqual(map.problems, []);
  const html = renderPage(map, { repoUrl: 'https://github.com/o/r/blob/main', sourceDir: 'docs' });
  const card = /<article class="card group">([\s\S]*?)<\/article>/.exec(html)[1];
  const [open, done] = card.split('<details class="done-list">');
  assert.match(open, /做一半[\s\S]*還沒做/);
  assert.doesNotMatch(open, /做完/);
  assert.match(done, /^<summary>已完成 2 項<\/summary><ul>.*做完甲.*做完乙.*<\/ul><\/details>$/);
  // 長說明：摘要只有開頭 50 個字（純文字、跳脫），全文在 details 裡、連結照接。
  const folds = [...html.matchAll(/<details class="note-more"><summary><span class="preview">([^<]*)<\/span><span class="less">收起<\/span><\/summary><div class="note">([\s\S]*?)<\/div><\/details>/g)];
  assert.ok(folds.length >= 2);
  for (const [, preview, full] of folds) {
    assert.equal(preview, `很長的說明${'字'.repeat(45)}…（展開）`);
    assert.match(full, /<a href="https:\/\/github\.com\/o\/r\/blob\/main\/docs\/tasks\/a\.md">連結<\/a>/);
    assert.match(full, /&lt;b&gt;$/);
  }
  assert.doesNotMatch(html, /<details class="note-more"><summary><span class="preview">短的/);
  // 全部都完成的群組只有收起來的那一串；沒有已完成的不加。
  const allDone = renderPage(parseFeatureMap(withRows(['| 甲 | 已完成 | M1 | — | |'])));
  assert.match(allDone, /<article class="card group">(?:(?!<ul>)[\s\S])*?<\/svg><details class="done-list"><summary>已完成 1 項<\/summary>/);
  const noneDone = renderPage(parseFeatureMap(withRows(['| 甲 | 進行中 | M1 | — | |'])));
  assert.doesNotMatch(noneDone, /class="done-list"/);
  // 篩選「已完成」時展開，其他狀態時整串藏起來。
  assert.match(html, /list\.open = want === 'done';/);
  assert.match(html, /list\.classList\.toggle\('hidden', want !== 'all' && want !== 'done'\);/);
});

// 「進行中的 PR 與待辦」（docs/plans/ai-collab.md〈4. 開場〉）：和開場摘要同一組收集函式；網頁是公開的，PR 只列擁有者開的編號、標題、分支。
const FOUND = {
  slug: 'o/r', owner: 'o', complete: true, decision: { ok: true, text: '決定編號：main 最新是 D-015，下一個可以用 D-016。' },
  prs: [
    { number: 12, title: '<script>alert(1)</script>改畫面', branch: 'claude/x"y', draft: true, mine: true, body: '交接單的內文：不該上網頁' },
    { number: 13, title: '外人的標題', branch: 'evil', draft: false, mine: false, body: '外人的說明' },
  ],
};
const DUE = [{ line: 104, summary: '補做：<b>某件事</b>', reason: '到期' }, { line: 117, summary: '補測：另一件', reason: '日期 2026-12-01 到了' }];

test('進行中的 PR：只留擁有者開的編號、標題、分支、草稿；別人的只算個數；說明不帶', () => {
  const live = liveFrom(FOUND, DUE);
  assert.deepEqual(live.prs, [{ number: 12, title: '<script>alert(1)</script>改畫面', branch: 'claude/x"y', draft: true }]);
  assert.equal(live.others, 1);
  assert.doesNotMatch(JSON.stringify(live), /交接單的內文|外人/);
  assert.deepEqual(liveFrom({ error: '查不到' }, DUE), { error: true, prs: [], others: 0, due: DUE, decision: '' });
});

test('進行中的 PR：文字一律跳脫，PR 與 backlog 的連結從 --repo-url 推；沒給網址只放文字', () => {
  const html = renderLive(liveFrom(FOUND, DUE), { repoUrl: 'https://github.com/o/r/blob/main', builtAt: '2026-12-18T14:00:00Z' });
  assert.doesNotMatch(html, /<script>|<b>|外人/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;改畫面 <span class="chip todo">草稿<\/span>/);
  assert.match(html, /<code>claude\/x&quot;y<\/code>/);
  assert.match(html, /<a href="https:\/\/github\.com\/o\/r\/pull\/12">#12<\/a>/);
  assert.match(html, /<a href="https:\/\/github\.com\/o\/r\/blob\/main\/docs\/backlog\.md\?plain=1#L104">第 104 行<\/a>：補做：&lt;b&gt;某件事&lt;\/b&gt;<\/li>/);
  assert.match(html, /第 117 行<\/a>：補測：另一件（日期 2026-12-01 到了）/);
  assert.match(html, /另有 1 個別人開的 PR 沒列/);
  assert.match(html, /決定編號：main 最新是 D-015，下一個可以用 D-016。/);
  assert.match(html, /這一版是 2026-12-18 22:00（台北）/);
  const plain = renderLive(liveFrom(FOUND, DUE));
  assert.doesNotMatch(plain, /<a /);
  assert.match(plain, />#12</);
});

test('進行中的 PR：查不到時只說這次沒查到；沒有 PR、沒有到期的各說一句；沒加 --live 就沒有這一節', async () => {
  const failed = renderLive(liveFrom({ error: 'gh 不能用' }, DUE));
  assert.match(failed, /這次沒查到開著的 PR/);
  assert.doesNotMatch(failed, /gh 不能用|決定編號/);
  assert.match(failed, /到期的技術債 2 列/, '技術債是讀 repo 裡的 backlog，查不到 PR 也照印');
  const unfinished = renderLive(liveFrom({ ...FOUND, decision: { ok: false, text: '決定編號：…照上面的說明補齊再跑…' } }, []));
  assert.match(unfinished, /決定編號：這次沒算完，下次重建再算。/);
  assert.doesNotMatch(unfinished, /照上面的說明/);
  const empty = renderLive(liveFrom({ ...FOUND, prs: [] }, []));
  assert.match(empty, /沒有開著的 PR/);
  assert.match(empty, /沒有到期的技術債/);
  const root = mkdtempSync(join(tmpdir(), 'dashboard-live-'));
  try {
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'feature-map.md'), SAMPLE);
    assert.equal(await main(['--out', 'site'], root, { GITHUB_SERVER_URL: '', GITHUB_REPOSITORY: '' }), 0);
    assert.doesNotMatch(readFileSync(join(root, 'site', 'index.html'), 'utf8'), /進行中的 PR 與待辦/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('進行中的 PR：真的跑 build.mjs --live（沒有 origin、查不到 PR）：照樣產生、結束在 0、CSP 沒被破壞', () => {
  // 直接執行這支：最上層用 await 時 --live 會因循環 import 卡死（exit 13），只有子行程跑得出來。
  const root = mkdtempSync(join(tmpdir(), 'dashboard-live-run-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'feature-map.md'), SAMPLE);
    const result = spawnSync(process.execPath, [join(REPO, 'tools', 'project-dashboard', 'build.mjs'), '--live', '--out', 'site'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_SERVER_URL: '', GITHUB_REPOSITORY: '' }, timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /進行中的 PR：origin 不是 GitHub 的網址/);
    const html = readFileSync(join(root, 'site', 'index.html'), 'utf8');
    assert.match(html, /<h2>進行中的 PR 與待辦<\/h2>[\s\S]*這次沒查到開著的 PR/);
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-/);
    assert.doesNotMatch(html, / style=| on\w+=/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
