// tools/handoff.mjs 與 .github/workflows/handoff.yml 的測試：PR 說明的四塊有空欄就擋合併，PR 說明只當資料讀（docs/workflow.md〈草稿 PR 與接力卡〉）。
// 執行：node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PACKAGE_MAX, check, fieldLine, goalLine, parse, parsePackages, plainLine } from '../tools/handoff.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(REPO, 'tools', 'handoff.mjs');
const TEMPLATE = readFileSync(join(REPO, '.github', 'pull_request_template.md'), 'utf8');
const temp = mkdtempSync(join(tmpdir(), 'handoff-'));
after(() => rmSync(temp, { recursive: true, force: true }));

const pack = (number, extra = {}) => {
  const fields = { 目標: '做甲', 要讀: 'a.mjs', 驗收: 'node --test 全過', 風險: '一般', 負責: 'Claude', ...extra };
  return [`第 ${number} 步｜名稱 ${number}`, ...Object.entries(fields).filter(([, value]) => value !== undefined).map(([name, value]) => `${name}：${value}`)].join('\n');
};
/** 把範本填好。overrides：{ '欄名': 值, packages: 〈工作包〉的內容 }。 */
const filled = ({ packages = '—', ...fields } = {}) => TEMPLATE.replace(/<!--[\s\S]*?-->\n?/g, '').split('\n').map((line) => {
  if (line === '-') return packages;
  const field = /^- ([^：]+)：$/.exec(line);
  return field ? `- ${field[1]}：${fields[field[1].replace(/（.*?）/g, '')] ?? `寫了${field[1]}`}` : line;
}).join('\n');
const errors = (body, options) => check(body, TEMPLATE, options);

describe('handoff：範本與欄位', () => {
  test('範本是四塊，原封不動送出會被擋（每個空欄各一條）', () => {
    assert.deepEqual([...parse(TEMPLATE).keys()], ['目的與不做的範圍', '工作包', '驗收', '請審查者看什麼']);
    const problems = errors(TEMPLATE);
    assert.equal(problems.length, 7, problems.join('\n'));
    assert.ok(problems.includes('〈驗收〉的「怎樣算做完」是空的'));
    assert.ok(problems.includes('〈工作包〉是空的：用不到寫「—」'));
  });

  test('填好就過；Windows 的換行、標題加編號、標題加粗也看得懂', () => {
    assert.deepEqual(errors(filled()), []);
    assert.deepEqual(errors(filled().replaceAll('\n', '\r\n')), []);
    assert.deepEqual(errors(filled().replace('## 驗收', '## 3. **驗收**')), []);
  });

  test('小改動：目的、怎樣算做完、讀稿各一句，其他寫「—」', () => {
    const body = '## 目的與不做的範圍\n- 目的：修錯字\n- 不做、延後的：—\n## 工作包\n—\n## 驗收\n- 怎樣算做完：檢查全綠\n- 這份說明的讀稿：沒有發現\n## 請審查者看什麼\n- 要看：—\n- 已審：—\n';
    assert.deepEqual(errors(body), []);
  });

  test('空的說明：叫他照範本寫', () => {
    for (const body of ['', null, '  \n']) assert.match(errors(body)[0], /PR 說明是空的/);
  });

  test('刪掉一塊、舊的九欄：擋下，說哪一塊不見了', () => {
    assert.deepEqual(errors(filled().replace(/## 工作包[\s\S]*?(?=## 驗收)/, '')), ['〈工作包〉不見了：四塊的標題照範本寫，用不到的寫「—」']);
    const old = '## 1. 分支與起點\n\n- 分支：x\n\n## 2. 目的與不做的範圍\n\n- 目的（一句）：做甲\n- 這次不做：乙\n\n## 3. 驗收清單\n\n- [x] a\n';
    assert.deepEqual(errors(old).filter((text) => text.includes('不見了')).length, 3);
    assert.equal(goalLine(parse(old), 50), '做甲', '還沒換寫法的 PR，開場摘要照樣讀得到目的');
  });

  test('目的、怎樣算做完、讀稿只寫「沒有」的各種寫法：擋下；其他欄可以', () => {
    for (const name of ['目的', '怎樣算做完', '這份說明的讀稿']) {
      for (const none of ['—', '—。', '無。', 'TODO', 'none', 'tbd', '待補', '.', '\u200b—', '&nbsp;']) {
        const problems = errors(filled({ [name]: none }));
        assert.equal(problems.length, 1, `${name}：${JSON.stringify(none)}`);
        assert.match(problems[0], new RegExp(`「${name}」只寫了「—」`));
      }
    }
    assert.deepEqual(errors(filled({ '不做、延後的': '—', 要看: '—', 已審: '—', 這份說明的讀稿: '沒有發現' })), []);
  });

  test('HTML 註解裡的字不算填；程式碼區塊裡的註解與 # 留著', () => {
    assert.deepEqual(errors(filled({ 要看: '<!-- 之後寫 -->' })), ['〈請審查者看什麼〉的「要看」是空的']);
    const sections = parse(filled({ packages: `\`\`\`text\n${pack(1, { 目標: '改 <!-- x --> 那一段' })}\n## 不是標題\n\`\`\`` }));
    assert.match(sections.get('工作包').text, /改 <!-- x --> 那一段[\s\S]*## 不是標題/);
    assert.ok(sections.has('驗收'));
  });

  test('反引號裡提到註解的記號：不當成註解', () => {
    const body = filled({ 目的: '改 `<!--` 的解析' });
    assert.deepEqual(errors(body), []);
    assert.equal(goalLine(parse(body), 50), '改 <!-- 的解析');
  });

  test('註解沒關、程式碼區塊沒關：後面的塊不算，擋下', () => {
    for (const open of ['<!-- 沒關\n## 驗收', '```\n## 驗收']) assert.ok(errors(filled().replace('## 驗收', open)).some((text) => text.startsWith('〈驗收〉不見了')), open);
  });

  test('粗體的欄名、值寫在下一行、有冒號的子項目、自己加的小標：看得懂', () => {
    const one = (from, to) => errors(filled().replace(from, to));
    assert.deepEqual(one('- 目的（一句）：寫了目的（一句）', '- **目的（一句）：** 做某事'), []);
    assert.deepEqual(one('- 目的（一句）：寫了目的（一句）', '- 目的（一句）：\n做某事'), []);
    assert.deepEqual(one('- 已審：寫了已審', '- 已審：\n\n  - 第 1 輪（`abc`）：3 條\n  - 第 2 輪：沒有'), []);
    assert.deepEqual(one('## 驗收\n', '## 驗收\n\n### 背景\n'), []);
    assert.deepEqual(one('- 要看：寫了要看\n- 已審', '- 要看：\n- 已審'), ['〈請審查者看什麼〉的「要看」是空的'], '下一欄不算這一欄的值');
    assert.deepEqual(one('- 已審：寫了已審', '- 已審：\n  - 第 1 輪：'), ['〈請審查者看什麼〉的「已審」是空的'], '子項目冒號後面空著不算');
    const reviewed = parse(filled().replace('- 已審：寫了已審', '- 已審：\n  - 第 1 輪（`abc`）：3 條\n  - 第 2 輪：沒有'));
    assert.equal(fieldLine(parse(filled().replace('- 已審：寫了已審', '- 已審：第 1 輪\n\n署名')), '請審查者看什麼', '已審', 99), '第 1 輪', '沒縮排的下一行不蓋掉值');
    assert.equal(fieldLine(reviewed, '請審查者看什麼', '已審', 99), '第 1 輪（abc）：3 條；第 2 輪：沒有');
  });

  test('整份說明的清單一起縮排：同一層的還是各自一欄，更深的才接進上一欄', () => {
    for (const indent of ['  ', '\t']) {
      const body = filled({ 已審: '' }).replace(/^- 已審：.*$/m, '- 已審：\n  - 第 1 輪：3 條').replace(/^(?=\s*- )/gm, indent);
      assert.deepEqual(errors(body), [], JSON.stringify(indent));
      assert.equal(fieldLine(parse(body), '目的與不做的範圍', '目的', 99), '寫了目的（一句）');
      assert.equal(fieldLine(parse(body), '請審查者看什麼', '已審', 99), '第 1 輪：3 條');
    }
  });

  test('空格和 Tab 混著縮排：Tab 算四格', () => {
    const body = filled().replace(/^- 要看：.*$/m, '  - 要看：—').replace(/^- 已審：.*$/m, '  - 已審：\n\t- 第 1 輪：3 條');
    assert.equal(fieldLine(parse(body), '請審查者看什麼', '已審', 99), '第 1 輪：3 條');
  });

  test('同一個標題出現兩次：看第一個', () => {
    assert.deepEqual(errors(filled().replace('## 工作包\n', '## 工作包\n\n-\n\n## 工作包\n')), ['〈工作包〉是空的：用不到寫「—」']);
  });

  test('草稿只查目的與驗收；工作包寫了就查寫法', () => {
    const body = filled({ 要看: '', 已審: '', packages: '-' });
    assert.deepEqual(errors(body, { draft: true }), []);
    assert.equal(errors(body).length, 3);
    assert.deepEqual(errors(body.replace(/## 請審查者[\s\S]*/, ''), { draft: true }), []);
    assert.match(errors(body.replace(/## 驗收[\s\S]*/, ''), { draft: true }).join(), /^〈驗收〉不見了/);
    assert.equal(errors(filled({ 目的: '' }), { draft: true }).length, 1);
    assert.equal(errors(filled({ 這份說明的讀稿: '' }), { draft: true }).length, 1, '草稿也是公開的，要先讀稿');
    assert.equal(errors(filled({ packages: pack(1, { 驗收: '' }) }), { draft: true }).length, 1);
  });

  test('一行字：連結只留文字、控制字元拿掉、太長截斷、「—」是空的', () => {
    assert.equal(plainLine('做 [D-017](docs/x.md) 的 `brief`\n\u001b下一行', 50), '做 D-017 的 brief 下一行');
    assert.equal(plainLine('很長'.repeat(20), 5), '很長很長…');
    assert.equal(plainLine('—', 5), '');
    assert.equal(plainLine(undefined, 5), '');
  });
});

describe('handoff：工作包', () => {
  const read = (packages) => parsePackages(parse(filled({ packages })));

  test('每包一個程式碼區塊、全部寫在一起、寫成清單，都讀得到；整包原文留著', () => {
    const fenced = [1, 2].map((n) => `\`\`\`text\n${pack(n)}\n\`\`\``).join('\n\n');
    for (const text of [fenced, `${pack(1)}\n\n${pack(2)}`, `- ${pack(1).replaceAll('\n', '\n  - ')}\n- ${pack(2).replaceAll('\n', '\n  - ')}`]) {
      const { packages, problems } = read(text);
      assert.deepEqual(problems, [], text);
      assert.deepEqual(packages.map((item) => [item.number, item.title]), [[1, '名稱 1'], [2, '名稱 2']]);
    }
    assert.equal(read(fenced).packages[1].text, pack(2));
  });

  test('「—」與空的：沒有工作包，也沒有問題', () => {
    for (const text of ['—', '- —', '-']) assert.deepEqual(read(text), { packages: [], problems: [] });
  });

  test('少一個欄位、欄位空著、「—」：說第幾包的哪一欄', () => {
    for (const field of ['目標', '要讀', '驗收', '風險', '負責']) {
      assert.deepEqual(read(`${pack(1)}\n${pack(2, { [field]: undefined })}`).problems, [`〈工作包〉第 2 包的「${field}」不見了`]);
      assert.deepEqual(read(pack(1, { [field]: '' })).problems, [`〈工作包〉第 1 包的「${field}」是空的`]);
      assert.deepEqual(read(pack(1, { [field]: '—' })).problems, [`〈工作包〉第 1 包的「${field}」是空的`]);
    }
    for (const some of ['\n  a.mjs、b.mjs', '\n- [ ] a.mjs', '\n  - —\n  - a.mjs', '\n先看：\na.mjs']) assert.deepEqual(read(pack(1, { 要讀: some })).problems, [], `值寫在下一行可以：${some}`);
    for (const none of ['\n  - [ ]', '\n  - —', '\n  - [x] —', '- [ ]', '\n  1.', '\n  -\n  - 先看：', '\n備註：—']) {
      assert.deepEqual(read(pack(1, { 要讀: none })).problems, ['〈工作包〉第 1 包的「要讀」是空的'], `只有清單記號：${JSON.stringify(none)}`);
    }
  });

  test('包頭加粗體、標題、清單記號，欄名加括號：都認得', () => {
    for (const head of ['**第 2 步｜名稱 2**', '### 第 2 步｜名稱 2', '1. 第 2 步｜名稱 2', '- [ ] **第 2 步｜名稱 2**']) {
      const { packages, problems } = read(`${pack(1)}\n${pack(2).replace(/^.*/, head)}`);
      assert.deepEqual([problems, packages.at(-1).title], [[], '名稱 2'], head);
    }
    assert.deepEqual(read(pack(1).replace('目標：', '目標（一句）：')).problems, []);
  });

  test('最後一包的包頭寫錯：擋下，不當成前一包的內容；欄位裡寫「第 1 步：」的操作步驟不擋', () => {
    for (const head of ['第三步｜名稱', '第 3 步：名稱', '**第 3 包**：名稱', '最後一包']) assert.match(read(`${pack(1)}\n${pack(2)}\n${pack(3).replace(/^.*/, head)}`).problems.join(), /第 2 包裡好像還有另一包：每包第一行寫「第 3 步｜名稱」/, head);
    assert.match(read(`${pack(1)}\n${pack(2, { 風險: undefined, 負責: undefined }).replace('｜', '：')}`).problems.join(), /好像還有另一包/, '寫錯包頭又少欄位');
    for (const steps of ['\n  - 第 1 步：執行 node --test\n  - 第 2 步：確認輸出', '\n第 1 步：執行\n第 2 步：看風險\n目標：全過']) assert.deepEqual(read(pack(1, { 驗收: steps })).problems, [], steps);
  });

  test('編號跳號、重複、不從 1 開始；沒有名稱；看不出哪一包；前面有別的字', () => {
    for (const text of [`${pack(1)}\n${pack(3)}`, `${pack(1)}\n${pack(1)}`]) assert.match(read(text).problems.join(), /第 2 包的編號不對/);
    assert.match(read(pack(2)).problems.join(), /第 1 包的編號不對/);
    assert.match(read(pack(1).replace('名稱 1', '')).problems.join(), /第 1 包沒有名稱/);
    assert.match(read('先做這個，再做那個').problems.join(), /看不出哪一包/);
    assert.match(read(`先看這裡\n${pack(1)}`).problems.join(), /第一包前面有別的字/);
  });

  test(`一包剛好 ${PACKAGE_MAX} 字可以，多一個字就擋：接力卡要原文印得下，每行縮排的兩格也算`, () => {
    const size = pack(1, { 目標: '' }).length + 6 * 2;
    assert.match(read(`${pack(1)}\n${'a\n'.repeat(250)}`).problems.join(), /超過 700 字/, '很多短行');
    assert.deepEqual(read(pack(1, { 目標: '字'.repeat(PACKAGE_MAX - size) })).problems, []);
    assert.match(read(pack(1, { 目標: '字'.repeat(PACKAGE_MAX - size + 1) })).problems.join(), /超過 700 字/);
  });

  test('ai-collab.md 與範本註解裡的例子照自己的規則寫', () => {
    const doc = readFileSync(join(REPO, 'docs', 'plans', 'ai-collab.md'), 'utf8');
    const example = /```text\n(第 \d+ 步｜[\s\S]*?)\n```/.exec(doc)[1];
    const inTemplate = /例如：\n\n([\s\S]*?)\n-->/.exec(TEMPLATE)[1];
    for (const text of [example, inTemplate]) assert.deepEqual(read(text.replace(/第 \d+ 步/, '第 1 步')).problems, [], text);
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
    const draftBody = filled({ 要看: '', 已審: '' });
    assert.equal(run({ pull_request: { body: draftBody, draft: true } }).status, 0);
    assert.equal(run({ pull_request: { body: draftBody, draft: false } }).status, 1);
    assert.equal(run({ pull_request: { body: null } }).status, 1);
  });

  test('不是 pull_request 事件：exit 2', () => assert.equal(run({ push: {} }).status, 2));

  test('不印 PR 說明的內容：說明裡寫 GitHub 的指令也不會被執行', () => {
    // 說明是外人寫得到的：印出來的話，「::」開頭的行會被 GitHub 當成工作流程的指令。
    const body = filled({ 目的: '::set-output name=x::y', 要看: '', packages: `::add-mask::a\n${pack(1, { 驗收: '' })}\n::add-mask::b：` });
    const result = run({ pull_request: { body, draft: false } }, { GITHUB_ACTIONS: 'true' });
    assert.equal(result.status, 1);
    assert.ok(!result.stdout.includes('set-output') && !result.stdout.includes('add-mask'), result.stdout);
    assert.match(result.stdout, /::error title=PR 說明::〈請審查者看什麼〉的「要看」是空的/);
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
