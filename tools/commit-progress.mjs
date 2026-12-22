// 提交訊息最後的進度與讀稿結果：Step、Next、Avoid、Leak-Read（docs/plans/ai-collab.md〈4. 工作包與接力卡〉、D-017）。
// 只有解析與格式的規則，不碰 git、不印東西：git hook（tools/leak-scan.mjs）與接力卡共用這一份。
//
//   Step: 2/5
//   Next: wire alert lines into the desktop chart
//   Avoid: redrawing with setInterval, it drops frames
//   Leak-Read: clean
//
// 只認訊息最後的「名稱: 值」那幾段（後面接 Co-Authored-By: 這類其他行、中間隔空行都可以），第一行的標題不算。
// squash 合併後 main 上的訊息是好幾則接在一起：只讀得到最後一則的，前面幾則的留在內文裡，不算錯（要不要擋由呼叫端決定）。

/** 這幾行的名稱（小寫）→ 正式的寫法。 */
const KEYS = new Map([['step', 'Step'], ['next', 'Next'], ['avoid', 'Avoid'], ['leak-read', 'Leak-Read']]);
/** 「名稱: 值」的一行。名稱照 git trailer：英數字與連字號，後面直接接冒號。 */
const FIELD = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/;
const STEP = /^([1-9]\d{0,2})\/([1-9]\d{0,2})$/;

/** 全形的冒號、數字與斜線當成半形：寫成全形時當作寫錯格式處理，不會靜靜跳過。 */
const normal = (line) => line.normalize('NFKC').trimEnd();

/**
 * 讀一則提交訊息（git 會拿掉的註解行由呼叫端先拿掉）。
 * @param {string} message
 * @returns {{ step?: { at: number, of: number }, next?: string, avoid?: string, clean: boolean, problems: string[], misplaced: string[] }}
 *   clean：有 Leak-Read: clean。problems：寫錯的地方（給人看的句子，不帶訊息的內容）。
 *   misplaced：不在最後那幾段、所以沒算的 Step 與 Leak-Read（剛寫的訊息要擋；squash 過的不用管）。
 */
export function parseProgress(message) {
  const lines = message.split(/\r?\n/).map(normal);
  const first = lines.findIndex(Boolean);
  // 從最後一段往上，整段都是「名稱: 值」（或縮排的續行）才算；碰到不是的那一段、或標題就停。
  let start = lines.length;
  for (let end = lines.length; end > first;) {
    while (end > first && !lines[end - 1]) end--;
    let from = end;
    while (from > first && lines[from - 1]) from--;
    const paragraph = lines.slice(from, end);
    if (from <= first || !FIELD.test(paragraph[0]) || !paragraph.every((line) => FIELD.test(line) || /^\s/.test(line))) break;
    start = from;
    end = from;
  }
  const found = new Map();
  const problems = [];
  let last;
  for (const line of lines.slice(start)) {
    if (/^\s/.test(line)) {
      if (last) last.value = `${last.value} ${line.trim()}`.trim();
      continue;
    }
    const match = FIELD.exec(line);
    const key = match && KEYS.get(match[1].toLowerCase());
    last = key ? { value: match[2].trim() } : undefined;
    if (!key) continue;
    if (found.has(key)) problems.push(`${key}: 只能寫一行`);
    found.set(key, last);
  }
  const misplaced = [];
  for (const line of lines.slice(0, start)) {
    const key = KEYS.get(FIELD.exec(line)?.[1].toLowerCase());
    if ((key === 'Step' || key === 'Leak-Read') && !misplaced.includes(key)) misplaced.push(key);
  }

  const value = (key) => found.get(key)?.value || undefined;
  let step;
  if (found.has('Step')) {
    const match = STEP.exec(value('Step') ?? '');
    if (!match) problems.push('Step: 的格式不對，要寫成「Step: 2/5」（第幾步/共幾步，後面不接別的字）');
    else if (Number(match[1]) > Number(match[2])) problems.push('Step: 的第幾步比總步數大');
    else step = { at: Number(match[1]), of: Number(match[2]) };
    if (step && step.at < step.of && !value('Next')) problems.push('Step: 還沒到最後一步，要有 Next:（下一步做什麼，用英文寫一行）');
  }
  if (found.has('Leak-Read') && value('Leak-Read') !== 'clean') problems.push('Leak-Read: 只能寫 clean：讀稿沒有發現（或改到沒有發現）才寫這一行');
  return { step, next: value('Next'), avoid: value('Avoid'), clean: found.has('Leak-Read') && !problems.some((text) => text.startsWith('Leak-Read:')), problems, misplaced };
}

/**
 * 一個分支做到哪：最近一筆帶 Step: 的提交。接力卡（tools/relay.mjs）與開場摘要（tools/in-flight.mjs）共用。
 * @param {{ message: string }[]} commits 由新到舊
 * @returns {{ index: number, step?: { at: number, of: number }, next?: string, avoid?: string, unread: number, highest: number }}
 *   index：那一筆是第幾個（沒有就是 -1）。next、avoid：那一筆與比它新的提交裡最新的一句（做到一半的存檔、修補也可以留話）。unread：比它新、寫了 Step: 卻讀不懂的有幾筆。highest：所有提交寫過的最大步數。
 */
export function latestProgress(commits) {
  const all = commits.map((commit) => parseProgress(commit.message));
  const index = all.findIndex((found) => found.step);
  const newer = index < 0 ? all : all.slice(0, index);
  return {
    index,
    step: all[index]?.step,
    next: [...newer, all[index]].find((found) => found?.next)?.next,
    avoid: [...newer, all[index]].find((found) => found?.avoid)?.avoid,
    unread: newer.filter((found) => found.misplaced.includes('Step') || found.problems.some((text) => text.startsWith('Step:'))).length,
    highest: Math.max(0, ...all.map((found) => found.step?.at ?? 0)),
  };
}

/**
 * 拿掉 git 不會存進 commit 的部分：剪刀線以下與註解行（commit-msg 收到的檔還有這些）。
 * @param {string} message
 * @param {string} [mark] 註解行的開頭，照 git 的 core.commentChar
 */
export function stripComments(message, mark = '#') {
  const kept = [];
  for (const line of message.split('\n')) {
    if (line.startsWith(`${mark} `) && /^-+ >8 -+$/.test(line.slice(mark.length + 1).trimEnd())) return [...kept, ''].join('\n');
    kept.push(line.startsWith(mark) ? '' : line);
  }
  return kept.join('\n');
}

/** GitHub squash 合併的訊息：標題最後是 (#PR 編號)，內文是好幾則接在一起，前面幾則的 Step 與 Leak-Read 本來就在中間。 */
export const isSquashMessage = (message) => / \(#\d+\)$/.test(message.split(/\r?\n/).find((line) => line.trim())?.trimEnd() ?? '');

/**
 * git 自己寫的合併訊息：git merge --no-edit 的那一行，後面只接 AI 的署名。沒有人寫進去的字，不用讀稿。
 * 分支名稱只認沒有空白的英數字與符號，遠端只認 GitHub，署名只認「哪一家 模型 版本」：不讓人把一句話或別的位址塞進這些位置。
 * 中文的分支名稱本身就可能是一句話，所以要讀稿。
 */
const MERGE_TITLE = /^Merge (?:(?:remote-tracking )?branch(?:es)?|commit|tag) '[\w./@+#-]+'(?: of (?:https:\/\/|(?:ssh:\/\/)?git@)?github\.com[/:][\w.-]+\/[\w.-]+)?(?: into [\x21-\x7e]+)?$/;
const MERGE_TRAILER = /^(?:Co-Authored-By: (?:Claude|Gemini|Codex)(?: [A-Za-z]{2,8} [\d.]+| [\d.]+ [A-Za-z]{2,8})? <[^<>\s]+>|Claude-Session: https:\/\/claude\.ai\/code\/session_\w+)$/i;
export function isPlainMergeMessage(message) {
  const [title = '', ...rest] = message.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
  return MERGE_TITLE.test(title) && rest.every((line) => MERGE_TRAILER.test(line));
}
