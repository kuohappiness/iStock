// PR 說明的解析與檢查：四塊（目的與不做的範圍、工作包、驗收、請審查者看什麼），照 docs/workflow.md〈草稿 PR 與接力卡〉、
// docs/plans/ai-collab.md〈4. 工作包與接力卡〉。欄位照 .github/pull_request_template.md，範本改了這裡跟著讀，不另抄一份清單；
// 只有「哪幾欄不能只寫『—』」（REAL）與工作包的寫法（PACKAGE_FIELDS）寫在這裡。
// 用法：
//   node tools/handoff.mjs --event <事件 JSON 的路徑>   CI 用（.github/workflows/handoff.yml）：讀 pull_request 事件裡的說明與是不是草稿
//   node tools/handoff.mjs <說明的檔案> [--draft]        自己先查一次
// 有空欄就 exit 1。只印欄位的名稱，不印 PR 說明的內容：說明是外人寫得到的，印進 log 可能變成 GitHub 的指令。
// tools/in-flight.mjs 與 tools/relay.mjs（接力卡）用這裡的解析。只用 Node 內建的模組，Node 20 以上直接跑。
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const TEMPLATE = '.github/pull_request_template.md';
export const GOAL = '目的與不做的範圍';
export const PACKAGES = '工作包';
export const ACCEPTANCE = '驗收';
export const REVIEW = '請審查者看什麼';
/** 寫「—」不算填的欄：小改動也要寫。 */
const REAL = new Set(['目的', '怎樣算做完', '這份說明的讀稿']);
/** 草稿只查開 PR 時就寫得出來的兩塊；〈工作包〉寫了什麼的話，草稿也查寫法（接力卡靠它）。 */
const DRAFT_SECTIONS = new Set([GOAL, ACCEPTANCE]);
/** 一包一定要有的欄位（ai-collab.md〈4. 工作包與接力卡〉的例子）。 */
const PACKAGE_FIELDS = ['目標', '要讀', '驗收', '風險', '負責'];
/** 一包最多幾個字：接力卡全部 1,500 字，下一包要原文印得下。 */
export const PACKAGE_MAX = 700;
const NONE_WORDS = /^(?:—+|-+|－+|–+|\.+|無|沒有|待補|待填|n\/?a|none|tbd|todo)$/i;
/** 「沒有」的寫法：比對前去掉零寬字元、&nbsp; 與結尾的標點（「無。」「—。」也算）。 */
export const isNone = (value) => NONE_WORDS.test(value.replace(/[\u200b-\u200d\u2060\ufeff]|&nbsp;/gi, '').replace(/[。．.，,；;！!\s]+$/u, '').trim() || '—');

/** 欄名去掉粗體、反引號與括號裡的說明：「**目的（一句）**」→「目的」。 */
const labelKey = (label) => label.replace(/[*_`]/g, '').replace(/[（(][^）)]*[）)]/g, '').trim();

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * 說明 → Map(標題 → { text, items: [{ label, value }] })。二級標題開始新的一塊（前面的編號拿掉），三級以下是塊裡的小標。
 * HTML 註解拿掉（程式碼區塊與反引號裡的留著，那裡看得到）；程式碼區塊裡的 # 不是標題。
 * `- 標籤：值` 是有名字的欄（縮排比它深的接進它的值），其他項目與一般的行 label 是 null；`- [ ] 文字` 的勾選框不算內容。
 */
export function parse(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, ' ')
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?\n)?? {0,3}\1[^\n]*$|`[^`\n]+`|<!--[\s\S]*?(?:-->|$(?![\s\S]))/gm, (found) => (found.startsWith('<!--') ? '' : found));
  const sections = new Map();
  let current = null;
  let fence = '';
  for (const raw of text.split('\n')) {
    const mark = FENCE.exec(raw)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark && mark.startsWith(fence)) fence = '';
    const heading = !fence && !mark && /^##\s+(?:\d+\s*[.、．]\s*)?(.*?)\s*#*\s*$/.exec(raw);
    if (heading) {
      current = { lines: [], items: [] };
      const title = labelKey(heading[1]);
      if (!sections.has(title)) sections.set(title, current);
      continue;
    }
    if (!current) continue;
    current.lines.push(raw);
    // 塊裡自己加的小標與程式碼區塊的記號不算內容。
    if (mark || (!fence && /^#{1,6}\s/.test(raw))) continue;
    const line = raw.trim();
    if (!line) continue;
    const bullet = /^(?:[-*+]|\d+\.)\s*(?:\[[ xX]\]\s*)?(.*)$/.exec(line);
    // 粗體的記號拿掉再看：「- **目的**：x」「- **目的：** x」都是有名字的欄。
    const content = (bullet ? bullet[1] : line).replace(/\*\*|__/g, '').trim();
    const field = /^([^：:\s][^：:]{0,19})[：:]\s*(.*)$/.exec(content);
    const last = current.items.at(-1);
    const indent = /^\s*/.exec(raw)[0].replaceAll('\t', '    ').length;
    // 縮排比有名字的欄深的（子項目、續行）：接進那一欄的值；子項目自己冒號後面空著的不算內容。
    if (last?.label && indent > current.indent) {
      if (!field || field[2].trim()) last.value = [last.value, content].filter(Boolean).join('；');
    } else if (field && !/^https?$/i.test(field[1])) {
      current.items.push({ label: labelKey(field[1]), value: field[2].trim() });
      current.indent = indent;
    }
    // 冒號後面空著，值寫在下一行、沒有縮排也不是項目：一樣算那一欄的值。
    else if (last?.label && !last.value && !bullet) last.value = content;
    else current.items.push({ label: null, value: content });
  }
  for (const section of sections.values()) section.text = section.lines.join('\n').trim();
  return sections;
}

/** 這一行有沒有寫東西：清單與勾選框的記號、「—」、冒號後面空著或寫「—」的都不算。 */
const written = (line) => {
  const content = line.replace(/^\s*(?:(?:[-*+]|\d+\.)(?:\s+|$))?(?:\[[ xX]\]\s*)?/, '');
  return !isNone(content) && !isNone(/^[^：:]{1,20}[：:](.*)$/.exec(content)?.[1] ?? content);
};

/** 工作包的第一行：「第 2 步｜名稱」；前面的清單、標題記號與粗體不管。 */
const PACKAGE_HEAD = /^[\s#>*+_-]*(?:\d+\.\s+)?(?:\[[ xX]\]\s*)?[*_]*第\s*(\d{1,3})\s*步\s*[｜|]\s*(.*?)[\s*_#]*$/;
/** 看起來是包頭、寫法卻不對的（「第三步｜」「第 3 步：」）：不擋的話會被當成前一包的內容，少算一包。 */
const ODD_HEAD = /^[\s#>*+_-]*第\s*(?:\d+|[一二三四五六七八九十]+)\s*[步包]\s*[*_]*[｜|：:]/;

/**
 * 〈工作包〉→ { packages: [{ number, title, text }], problems }。text 是整包的原文（程式碼區塊的記號與空行拿掉）。
 * problems 只有第幾包與欄名，不含說明的內容。寫「—」或空著：兩個都是空的。
 */
export function parsePackages(sections) {
  const lines = (sections.get(PACKAGES)?.text ?? '').split('\n').filter((line) => line.trim() && !FENCE.test(line));
  const packages = [];
  const before = [];
  for (const line of lines) {
    const head = PACKAGE_HEAD.exec(line);
    if (head) packages.push({ number: Number(head[1]), title: head[2], lines: [line.trim()] });
    else (packages.at(-1)?.lines ?? before).push(line.trimEnd());
  }
  const problems = [];
  const name = `〈${PACKAGES}〉`;
  const intro = before.some((line) => !isNone(line.replace(/^\s*[-*+]\s*/, '')));
  if (intro) problems.push(packages.length ? `${name}第一包前面有別的字：接力卡不會印，寫進包裡或別塊` : `${name}看不出哪一包：每包第一行寫「第 1 步｜名稱」，不用拆就寫「—」`);
  packages.forEach((item, index) => {
    item.text = item.lines.join('\n');
    delete item.lines;
    if (item.text.split('\n').slice(1).some((line) => ODD_HEAD.test(line))) problems.push(`${name}第 ${index + 1} 包裡有一行像另一包的開頭：寫成「第 ${index + 2} 步｜名稱」`);
    if (item.number !== index + 1) problems.push(`${name}第 ${index + 1} 包的編號不對：從第 1 步起照順序，不跳號、不重複`);
    if (!item.title) problems.push(`${name}第 ${index + 1} 包沒有名稱`);
    // 欄位 → 它的值：同一行的，加上到下一個欄位為止的每一行。
    const values = new Map();
    let field;
    for (const line of item.text.split('\n').slice(1).map((one) => one.replace(/\*\*/g, ''))) {
      const found = /^\s*(?:[-*]\s+)?([^：:]{1,20})[：:]\s*(.*)$/.exec(line);
      const starts = found && PACKAGE_FIELDS.includes(labelKey(found[1]));
      if (starts) values.set(field = labelKey(found[1]), []);
      if (field) values.get(field).push(starts ? found[2] : line);
    }
    for (const label of PACKAGE_FIELDS) {
      if (!values.get(label)?.some(written)) problems.push(`${name}第 ${index + 1} 包的「${label}」${values.has(label) ? '是空的' : '不見了'}`);
    }
    // 接力卡印的時候每一行縮排兩格，也佔字數。
    if (item.text.length + item.text.split('\n').length * 2 > PACKAGE_MAX) problems.push(`${name}第 ${index + 1} 包超過 ${PACKAGE_MAX} 字（每行多算 2 字）：拆小，或把細節放規格、這裡寫連結`);
  });
  return { packages, problems };
}

/** 值算不算填了：空的不算；real 時「—」也不算。 */
const filled = (value, real) => Boolean(value) && !(real && isNone(value));

/**
 * 檢查說明。template：範本的內容；draft：是不是草稿 PR。回傳問題清單（只有欄名，不含說明的內容），空的代表通過。
 */
export function check(body, template, { draft = false } = {}) {
  if (!String(body ?? '').trim()) return [`PR 說明是空的：照 ${TEMPLATE} 的四塊寫`];
  const got = parse(body);
  const problems = [];
  for (const [title, section] of parse(template)) {
    const name = `〈${title}〉`;
    const have = got.get(title);
    if (!have) {
      if (!draft || DRAFT_SECTIONS.has(title)) problems.push(`${name}不見了：四塊的標題照範本寫，用不到的寫「—」`);
      continue;
    }
    if (title === PACKAGES) problems.push(...parsePackages(got).problems);
    if (draft && !DRAFT_SECTIONS.has(title)) continue;
    const labels = section.items.filter((item) => item.label).map((item) => item.label);
    for (const label of labels) {
      const values = have.items.filter((item) => item.label === label).map((item) => item.value);
      if (!values.some((value) => filled(value, REAL.has(label)))) {
        problems.push(`${name}的「${label}」${values.some(Boolean) ? '只寫了「—」，這欄要寫實際的內容' : '是空的'}`);
      }
    }
    if (!labels.length && !have.items.some((item) => item.value)) problems.push(`${name}是空的：用不到寫「—」`);
  }
  return problems;
}

/** 摘要用的一行字：連結只留文字、反引號與控制字元拿掉、太長截斷；沒有或只寫「—」回傳空字串。 */
export function plainLine(value, max) {
  const plain = String(value ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replaceAll('`', '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  if (isNone(plain)) return '';
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

/** 某一塊裡有名字的欄的值（一行字）。 */
export const fieldLine = (sections, title, label, max) => plainLine(sections.get(title)?.items.find((item) => item.label === label)?.value, max);

/** 目的：照範本寫的那一欄；整塊寫成一段話、沒有欄名時用那段話。 */
export function goalLine(sections, max) {
  const section = sections.get(GOAL);
  return section?.items.some((item) => item.label === '目的') ? fieldLine(sections, GOAL, '目的', max) : plainLine(section?.text, max);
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
  const scope = draft ? `草稿只查〈${[...DRAFT_SECTIONS].join('〉〈')}〉與工作包的寫法，改成可以審時四塊都查` : '四塊都查';
  if (!problems.length) {
    console.log(`PR 說明寫好了（${scope}）`);
    return 0;
  }
  // 問題只有範本裡的欄名（repo 裡的文字），不含 PR 說明：可以安全地當成 GitHub 的錯誤註記印出來。
  const prefix = process.env.GITHUB_ACTIONS === 'true' ? '::error title=PR 說明::' : '  ';
  console.log(`PR 說明有 ${problems.length} 處要補（${scope}；照 docs/workflow.md〈草稿 PR 與接力卡〉）：`);
  for (const problem of problems) console.log(`${prefix}${problem}`);
  return 1;
}

/** 直接執行時才跑 main：經符號連結或 junction 執行時，兩邊都換成真正的路徑再比（和 tools/leak-scan.mjs 一樣）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
