// 交接單（PR 說明）的解析與檢查（docs/workflow.md〈草稿 PR 與交接單〉、D-015 第 3 點）。欄位照 .github/pull_request_template.md，
// 範本改了這裡跟著讀，不另抄一份欄位清單；只有「哪幾欄不能只寫『—』」寫在這裡（REAL）。
// 用法：
//   node tools/handoff.mjs --event <事件 JSON 的路徑>   CI 用（.github/workflows/handoff.yml）：讀 pull_request 事件裡的說明與是不是草稿
//   node tools/handoff.mjs <說明的檔案> [--draft]        自己先查一次
// 有空欄就 exit 1。只印欄位的名稱，不印 PR 說明的內容：說明是外人寫得到的，印進 log 可能變成 GitHub 的指令。
// tools/in-flight.mjs 用 summary() 印每個 PR 的目的與下一步。只用 Node 內建的模組，Node 20 以上直接跑。
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const TEMPLATE = '.github/pull_request_template.md';
/** 寫「—」不算填：〈1. 分支與起點〉兩欄、〈2.〉的目的、〈5. 已經跑過的檢查〉（workflow.md：小 PR 也要填這幾欄）。 */
const REAL = { 1: true, 2: ['目的'], 5: true };
/** 草稿只查開 PR 時就要填的：分支、目的與範圍、驗收（workflow.md〈草稿 PR 與交接單〉）。 */
const DRAFT_SECTIONS = new Set([1, 2, 3]);
const NONE_WORDS = /^(?:—+|-+|－+|–+|\.+|無|沒有|待補|待填|n\/?a|none|tbd|todo)$/i;
/** 「沒有」的寫法：比對前去掉零寬字元、&nbsp; 與結尾的標點（「無。」「—。」也算）。 */
const isNone = (value) => NONE_WORDS.test(value.replace(/[\u200b-\u200d\u2060\ufeff]|&nbsp;/gi, '').replace(/[。．.，,；;！!\s]+$/u, '').trim() || '—');

/** 欄名去掉粗體、反引號與括號裡的說明：「**目的（一句）**」→「目的」。 */
const labelKey = (label) => label.replace(/[*_`]/g, '').replace(/[（(][^）)]*[）)]/g, '').trim();

/**
 * 說明 → Map(欄號 → { title, items: [{ label, value }] })。
 * HTML 註解拿掉；`- 標籤：值` 是有名字的欄，其他項目與一般的行 label 是 null；`- [ ] 文字` 的勾選框不算內容。
 */
export function parse(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const sections = new Map();
  let current = null;
  for (const raw of text.split('\n')) {
    const heading = /^#{2,3}\s+(\d+)\s*[.、．]\s*(.*?)\s*#*\s*$/.exec(raw);
    if (heading) {
      current = { title: heading[2], items: [] };
      if (!sections.has(Number(heading[1]))) sections.set(Number(heading[1]), current);
      continue;
    }
    // 欄裡自己加的小標（沒有欄號）不結束這一欄，也不算內容。
    if (!current || /^#{1,6}\s/.test(raw)) continue;
    const line = raw.trim();
    if (!line) continue;
    const bullet = /^(?:[-*+]|\d+\.)\s*(?:\[[ xX]\]\s*)?(.*)$/.exec(line);
    // 粗體的記號拿掉再看：「- **目的**：x」「- **目的：** x」都是有名字的欄。
    const content = (bullet ? bullet[1] : line).replace(/\*\*|__/g, '').trim();
    const field = /^([^：:\s][^：:]{0,19})[：:]\s*(.*)$/.exec(content);
    const last = current.items.at(-1);
    if (field && !/^https?$/i.test(field[1])) current.items.push({ label: labelKey(field[1]), value: field[2].trim() });
    // 有名字的欄冒號後面空著，值寫在下一行（縮排的子項目或不是項目的一般行）：算那一欄的值。
    else if (last?.label && !last.value && (!bullet || /^\s/.test(raw))) last.value = content;
    else current.items.push({ label: null, value: content });
  }
  return sections;
}

/** 值算不算填了：空的不算；real 時「—」也不算。 */
const filled = (value, real) => Boolean(value) && !(real && isNone(value));

/**
 * 檢查說明。template：範本的內容；draft：是不是草稿 PR。回傳問題清單（只有欄名，不含說明的內容），空的代表通過。
 */
export function check(body, template, { draft = false } = {}) {
  if (!String(body ?? '').trim()) return [`PR 說明是空的：照 ${TEMPLATE} 的九欄寫`];
  const want = parse(template);
  const got = parse(body);
  const problems = [];
  for (const [number, section] of want) {
    if (draft && !DRAFT_SECTIONS.has(number)) continue;
    const name = `〈${number}. ${section.title}〉`;
    const have = got.get(number);
    if (!have) {
      problems.push(`${name}不見了：用不到的欄寫「—」，不要刪欄`);
      continue;
    }
    const real = REAL[number];
    const realFor = (label) => real === true || (Array.isArray(real) && real.includes(label));
    // 範本裡本來就有文字的項目（例如「審查者只讀…」）是固定的說明，不算填。
    const fixed = new Set(section.items.filter((item) => item.value).map((item) => `${item.label}\0${item.value}`));
    const mine = have.items.filter((item) => !fixed.has(`${item.label}\0${item.value}`));
    const labels = section.items.filter((item) => item.label && !item.value).map((item) => item.label);
    for (const label of labels) {
      const values = mine.filter((item) => item.label === label).map((item) => item.value);
      if (!values.some((value) => filled(value, realFor(label)))) {
        problems.push(`${name}的「${label}」${values.some(Boolean) ? '只寫了「—」，這欄要寫實際的內容' : '是空的'}`);
      }
    }
    if (!labels.length) {
      // 「- 測試：」這種冒號後面空著的不算；有值時只看值（「- 測試：—」等於寫「—」）。
      const values = mine.map((item) => item.value);
      if (!values.some((value) => filled(value, realFor(null)))) {
        problems.push(`${name}${values.some(Boolean) ? '只寫了「—」，這欄要寫實際的內容' : '是空的'}${real ? '' : '：用不到寫「—」'}`);
      }
    }
  }
  return problems;
}

/** 一個欄位的第一個值，截到 max 個字；沒有或只寫「—」回傳空字串。 */
const cut = (value, max) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
function first(sections, number, label, max) {
  const value = (sections.get(number)?.items ?? []).find((item) => item.label === label && item.value)?.value ?? '';
  // 連結只留文字、反引號拿掉：摘要是給人與 AI 讀的一行字。
  const plain = value.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replaceAll('`', '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  return isNone(plain) ? '' : cut(plain, max);
}

/** in-flight.mjs 印的那一行：目的、做到、接著、卡在；都沒填回傳空字串。 */
export function summary(body, max = 50) {
  const sections = parse(body);
  const parts = [
    ['目的', first(sections, 2, '目的', max)],
    ['做到', first(sections, 9, '做到', max)],
    ['接著', first(sections, 9, '接著', max)],
    ['卡在', first(sections, 9, '卡在', max)],
  ].filter(([, value]) => value);
  return parts.map(([label, value]) => `${label}：${value}`).join('｜');
}

export function main(args) {
  const usage = '用法：node tools/handoff.mjs --event <事件 JSON> | <說明的檔案> [--draft]';
  let body;
  let draft = args.includes('--draft');
  const rest = args.filter((arg) => arg !== '--draft');
  try {
    if (rest[0] === '--event' && rest.length === 2) {
      const event = JSON.parse(readFileSync(rest[1], 'utf8'));
      if (!event.pull_request) {
        console.error('事件裡沒有 pull_request：這支只給 pull_request 事件用');
        return 2;
      }
      body = event.pull_request.body ?? '';
      draft = event.pull_request.draft === true;
    } else if (rest.length === 1 && !rest[0].startsWith('--')) {
      body = readFileSync(rest[0], 'utf8');
    } else {
      console.error(usage);
      return 2;
    }
  } catch (error) {
    console.error(`讀不到：${error.message}`);
    return 2;
  }
  const template = readFileSync(new URL(`../${TEMPLATE}`, import.meta.url), 'utf8');
  const problems = check(body, template, { draft });
  const scope = draft ? '草稿只查〈1〉〈2〉〈3〉，改成可以審時九欄都查' : '九欄都查';
  if (!problems.length) {
    console.log(`交接單的欄位都填了（${scope}）`);
    return 0;
  }
  // 問題只有範本裡的欄名（repo 裡的文字），不含 PR 說明：可以安全地當成 GitHub 的錯誤註記印出來。
  const prefix = process.env.GITHUB_ACTIONS === 'true' ? '::error title=交接單::' : '  ';
  console.log(`交接單有 ${problems.length} 欄沒填（${scope}；照 docs/workflow.md〈草稿 PR 與交接單〉，用不到的欄寫「—」）：`);
  for (const problem of problems) console.log(`${prefix}${problem}`);
  return 1;
}

/** 直接執行時才跑 main：經符號連結或 junction 執行時，兩邊都換成真正的路徑再比（和 tools/leak-scan.mjs 一樣）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
