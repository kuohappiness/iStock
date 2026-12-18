// tools/handoff.mjs 與 .github/workflows/handoff.yml 的測試：交接單（PR 說明）有空欄就擋合併，PR 說明只當資料讀（D-015 第 3 點）。
// 起因：docs/plans/ai-collab.md〈3. 溝通管道〉「必填欄位空著，CI 就擋合併」。
// 執行：node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, parse, summary } from '../tools/handoff.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(REPO, 'tools', 'handoff.mjs');
const TEMPLATE = readFileSync(join(REPO, '.github', 'pull_request_template.md'), 'utf8');
const temp = mkdtempSync(join(tmpdir(), 'handoff-'));
after(() => rmSync(temp, { recursive: true, force: true }));

/** 把範本填好：每個「標籤：」後面接值、每個空的項目換成一句。overrides：{ '標籤': 值 }、{ 3: 那一欄的內容 }。 */
function filled(overrides = {}) {
  let section = 0;
  return TEMPLATE.split('\n').map((line) => {
    const heading = /^## (\d+)\./.exec(line);
    if (heading) section = Number(heading[1]);
    const field = /^- ([^：]+)：$/.exec(line);
    if (field) {
      const name = field[1].replace(/（.*?）/g, '');
      return `- ${field[1]}：${overrides[name] ?? `寫了${name}`}`;
    }
    if (line === '-' || line === '- [ ]') return `- ${overrides[section] ?? `第 ${section} 欄的內容`}`;
    return line;
  }).join('\n');
}

describe('handoff：範本與欄位', () => {
  test('範本本身九欄都在，原封不動送出會被擋（每個空欄各一條）', () => {
    const sections = parse(TEMPLATE);
    assert.deepEqual([...sections.keys()], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const problems = check(TEMPLATE, TEMPLATE);
    assert.equal(problems.length, 14, problems.join('\n'));
    assert.ok(problems.some((p) => p.includes('〈1. 分支與起點〉的「分支」是空的')));
    assert.ok(problems.some((p) => p.includes('〈5. 已經跑過的檢查〉是空的')));
  });

  test('全部填好就過', () => assert.deepEqual(check(filled(), TEMPLATE), []));

  test('Windows 的換行（GitHub 網頁改說明時會這樣）也看得懂', () => assert.deepEqual(check(filled().replaceAll('\n', '\r\n'), TEMPLATE), []));

  test('空的說明：叫他照範本寫', () => {
    assert.match(check('', TEMPLATE)[0], /PR 說明是空的/);
    assert.match(check(null, TEMPLATE)[0], /PR 說明是空的/);
  });

  test('刪掉一欄：擋下，說用不到寫「—」', () => {
    const body = filled().replace(/## 6\.[\s\S]*?(?=## 7\.)/, '');
    assert.deepEqual(check(body, TEMPLATE), ['〈6. 沒做或延後的〉不見了：用不到的欄寫「—」，不要刪欄']);
  });

  test('用不到的欄寫「—」算填了', () => {
    const body = filled({ 這次不做: '—', 3: '—', 4: '—', 6: '—', 要看: '—', 不用看: '—', 8: '—', 卡在: '—' });
    assert.deepEqual(check(body, TEMPLATE), []);
  });

  test('分支、起點、目的、已經跑過的檢查只寫「—」：擋下（小 PR 也要填這幾欄）', () => {
    for (const [override, want] of [
      [{ 分支: '—' }, '「分支」只寫了「—」'],
      [{ '從哪個 commit 開始': '-' }, '「從哪個 commit 開始」只寫了「—」'],
      [{ 目的: '無' }, '「目的」只寫了「—」'],
      [{ 5: '—' }, '〈5. 已經跑過的檢查〉只寫了「—」'],
    ]) {
      const problems = check(filled(override), TEMPLATE);
      assert.equal(problems.length, 1, `${JSON.stringify(override)}：${problems.join('；')}`);
      assert.ok(problems[0].includes(want), problems[0]);
    }
  });

  test('HTML 註解裡的字、範本原有的固定句子、空的勾選框都不算填', () => {
    const body = filled({ 3: '[ ] <!-- 之後寫 -->', 8: '<!-- 第一輪 -->' });
    const problems = check(body, TEMPLATE);
    assert.deepEqual(problems, ['〈3. 驗收清單〉是空的：用不到寫「—」', '〈8. 第幾輪審查〉是空的：用不到寫「—」']);
    // 〈7〉只剩範本的固定句子「審查者只讀…」：兩個有名字的欄照樣要填。
    const seven = filled().replace(/- 要看：.*\n- 不用看：.*\n/, '- 要看：\n- 不用看：\n');
    assert.equal(check(seven, TEMPLATE).length, 2);
  });

  test('範本的沒名字的欄裡本來就有的句子，原封不動留著不算填', () => {
    const template = '## 1. 甲\n\n- 分支：\n\n## 4. 乙\n\n- 照抄的說明。\n-\n';
    assert.deepEqual(check('## 1. 甲\n\n- 分支：x\n\n## 4. 乙\n\n- 照抄的說明。\n-\n', template), ['〈4. 乙〉是空的：用不到寫「—」']);
    assert.deepEqual(check('## 1. 甲\n\n- 分支：x\n\n## 4. 乙\n\n- 照抄的說明。\n- 改了 a\n', template), []);
  });

  test('粗體的欄名、值寫在下一行、欄裡自己加的小標：看得懂', () => {
    const bold = filled().replace('- 目的（一句）：寫了目的', '- **目的（一句）：** 做某事').replace('- 分支：寫了分支', '- **分支**：`x`');
    assert.deepEqual(check(bold, TEMPLATE), []);
    const nextLine = filled().replace('- 目的（一句）：寫了目的', '- 目的（一句）：\n  做某事').replace('- 接著：寫了接著', '- 接著：\n\n  - 送審');
    assert.deepEqual(check(nextLine, TEMPLATE), []);
    const subheading = filled().replace('## 4. 改了哪些檔\n', '## 4. 改了哪些檔\n\n### 背景\n');
    assert.deepEqual(check(subheading, TEMPLATE), []);
    // 下一行是範本原有的固定句子（頂層的項目）：不算前一欄的值。
    const seven = filled().replace(/- 要看：.*\n- 不用看：.*\n/, '- 要看：x\n- 不用看：\n');
    assert.deepEqual(check(seven, TEMPLATE), ['〈7. 請審查者看什麼〉的「不用看」是空的']);
  });

  test('「沒有」的各種寫法：在不能只寫「—」的欄都擋', () => {
    for (const none of ['—。', '無。', 'TODO', 'none', 'tbd', '待補', '.', '\u200b—', '&nbsp;']) {
      assert.equal(check(filled({ 5: none }), TEMPLATE).length, 1, JSON.stringify(none));
    }
    assert.deepEqual(check(filled({ 5: 'node --test 全過' }), TEMPLATE), []);
  });

  test('同一個欄號出現兩次：看第一個；註解沒關：後面都不算', () => {
    const twice = filled().replace('## 5. 已經跑過的檢查\n', '## 5. 已經跑過的檢查\n\n-\n\n## 5. 已經跑過的檢查\n');
    assert.deepEqual(check(twice, TEMPLATE), ['〈5. 已經跑過的檢查〉是空的']);
    // 先拿掉範本自己的註解，免得後面的「-->」剛好把它關上。
    const open = filled().replace(/<!--[\s\S]*?-->/g, '').replace('## 9. 下一步', '<!-- 沒關的註解\n## 9. 下一步');
    assert.deepEqual(check(open, TEMPLATE), ['〈9. 下一步〉不見了：用不到的欄寫「—」，不要刪欄']);
  });

  test('冒號後面空著的項目不算填（「- 測試：」）', () => {
    assert.deepEqual(check(filled({ 5: '測試：' }), TEMPLATE), ['〈5. 已經跑過的檢查〉是空的']);
  });

  test('草稿只查〈1〉〈2〉〈3〉；改成可以審時九欄都查', () => {
    const draftBody = filled().replace(/## 4\.[\s\S]*$/, '## 4. 改了哪些檔\n\n-\n');
    assert.deepEqual(check(draftBody, TEMPLATE, { draft: true }), []);
    assert.ok(check(draftBody, TEMPLATE).length >= 5);
    assert.equal(check(filled({ 目的: '' }), TEMPLATE, { draft: true }).length, 1);
    assert.deepEqual(check(filled({ 3: '' }).replace(/## 4\.[\s\S]*$/, ''), TEMPLATE, { draft: true }), ['〈3. 驗收清單〉是空的：用不到寫「—」']);
  });

  test('摘要：目的與下一步，連結只留文字、太長截斷、「—」不印', () => {
    const body = filled({ 目的: '做 [D-015](docs/decisions/D-015.md) 的 `brief`', 做到: '寫完測試', 接著: '送審'.repeat(40), 卡在: '—' });
    const line = summary(body, 20);
    assert.ok(line.startsWith('目的：做 D-015 的 brief｜做到：寫完測試｜接著：'), line);
    assert.ok(line.endsWith('…'), line);
    assert.ok(!line.includes('卡在'), line);
    assert.equal(summary(TEMPLATE), '');
  });
});

describe('handoff：CI 的進入點', () => {
  const run = (event, env = {}) => {
    const file = join(temp, `event-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify(event));
    return spawnSync(process.execPath, [TOOL, '--event', file], { encoding: 'utf8', env: { ...process.env, ...env } });
  };

  test('填好的過、空的擋（exit 1），草稿看事件裡的 draft', () => {
    assert.equal(run({ pull_request: { body: filled(), draft: false } }).status, 0);
    assert.equal(run({ pull_request: { body: TEMPLATE, draft: false } }).status, 1);
    const draftBody = filled().replace(/## 4\.[\s\S]*$/, '## 4. 改了哪些檔\n\n-\n');
    assert.equal(run({ pull_request: { body: draftBody, draft: true } }).status, 0);
    assert.equal(run({ pull_request: { body: draftBody, draft: false } }).status, 1);
    assert.equal(run({ pull_request: { body: null } }).status, 1);
  });

  test('不是 pull_request 事件：exit 2', () => assert.equal(run({ push: {} }).status, 2));

  test('不印 PR 說明的內容：說明裡寫 GitHub 的指令也不會被執行', () => {
    // 說明是外人寫得到的：印出來的話，「::」開頭的行會被 GitHub 當成工作流程的指令。
    const body = filled({ 目的: '::set-output name=x::y' }).replace(/## 9\.[\s\S]*$/, '## 9. 下一步\n\n- 做到：\n- 接著：::add-mask::z\n- 卡在：\n');
    const result = run({ pull_request: { body, draft: false } }, { GITHUB_ACTIONS: 'true' });
    assert.equal(result.status, 1);
    assert.ok(!result.stdout.includes('set-output') && !result.stdout.includes('add-mask'), result.stdout);
    assert.match(result.stdout, /::error title=交接單::〈9\. 下一步〉的「做到」是空的/);
  });
});

describe('handoff：workflow 與規則集', () => {
  const workflow = readFileSync(join(REPO, '.github', 'workflows', 'handoff.yml'), 'utf8');
  const code = workflow.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');

  test('用 pull_request 事件，不用 pull_request_target；改說明、改成可以審都重查', () => {
    assert.match(code, /^on:\n  pull_request:\n/m);
    assert.doesNotMatch(code, /pull_request_target|workflow_run|issue_comment/);
    for (const type of ['opened', 'edited', 'synchronize', 'ready_for_review']) assert.match(code, new RegExp(`types: \\[[^\\]]*\\b${type}\\b`));
  });

  test('只給讀 repo 內容的權限、不碰 secret、PR 說明與標題不展開進指令', () => {
    assert.match(code, /^permissions:\n  contents: read\n\n/m);
    assert.doesNotMatch(code, /write|secrets\.|GITHUB_TOKEN|github\.token/);
    assert.doesNotMatch(code, /\$\{\{[^}]*github\.event/);
    assert.match(code, /persist-credentials: false/);
    assert.match(code, /run: node tools\/handoff\.mjs --event "\$GITHUB_EVENT_PATH"/);
  });

  test('action 固定到 commit 的雜湊', () => {
    for (const [, ref] of code.matchAll(/uses: [^@\s]+@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/);
  });

  test('main 的規則集把 handoff 列為必過，job 名稱對得上', () => {
    assert.match(code, /^jobs:\n  handoff:\n/m);
    const ruleset = JSON.parse(readFileSync(join(REPO, '.github', 'ruleset-main.json'), 'utf8'));
    const checks = ruleset.rules.find((rule) => rule.type === 'required_status_checks').parameters.required_status_checks.map((c) => c.context);
    assert.deepEqual(checks.sort(), ['gate', 'handoff']);
  });
});
