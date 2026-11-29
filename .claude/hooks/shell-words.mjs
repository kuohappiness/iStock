// 把 Bash、PowerShell、cmd 的指令字串拆成一個一個的指令（字、前面的變數設定、重導向），給 command-rules.mjs 用。
// 只拆到判斷需要的程度：引號、跳脫字元、heredoc、指令替換、分隔符號、重導向。
// - 引號、heredoc、here-string 裡的文字是資料，不當成指令；commit 訊息裡寫到危險的參數不會被誤擋
//   （例外：私人字詞清單的算式規則拿整段原文比對，引號裡的也算）。
// - 會被執行的部分照樣拆開：$(…)、`…`、<(…)、PowerShell 的 $(…)、@(…)，以及沒加引號的 heredoc 裡的 $(…)。
// - 變數、萬用字元、大括號不展開，照原樣留在字裡（私人字詞清單的規則自己展開大括號）；指令替換的結果不知道，字裡換成 UNKNOWN。
// - ${…}、$((…))、((…)) 裡的 $(…) 一樣拆開；case 的 pattern（a|b)）後面的 ) 不當成括號。
// 拆不完（引號沒關、括號不成對）時 ok 是 false，呼叫端擋下。只用 Node 內建的功能。

/** 字裡無法事先知道的部分（指令替換的結果）。 */
export const UNKNOWN = '\u0001';
const MAX_DEPTH = 8;

/**
 * 拆開一段指令。
 * @param {string} script
 * @param {'bash' | 'pwsh' | 'cmd'} mode
 * stdin 是 heredoc、here-string 給這個指令的輸入，stdinLive 表示它會展開變數與指令替換（沒加引號的 heredoc、here-string）；
 * stdinFrom 是用 | 接過來的前一個指令；stdinGroup 表示 | 前面是一組指令（{ …; }、( … )、迴圈、if、case）：
 * 組裡每個指令的輸出都會送過來，stdinFrom 只是組裡最後一個。
 * @returns {{ ok: boolean, commands: { words: string[], assigns: { name: string, value: string }[], redirects: { op: string, target: string }[], stdin?: string, stdinLive?: boolean, stdinFrom?: object, stdinGroup?: boolean }[] }}
 */
export function parse(script, mode = 'bash') {
  const commands = [];
  const result = scan(String(script), 0, mode, 0, commands, false);
  return { ok: result.ok && result.end >= script.length, commands };
}

const BASH_RESERVED = new Set(['!', '{', '}', 'then', 'else', 'elif', 'do', 'done', 'fi', 'if', 'while', 'until', 'esac']);

/**
 * bash 指令開頭不是指令本身的字有幾個：保留字（do、then、!、{ …）、time 與 time -p（後面可以接 --）、function 名稱、coproc 與 coproc 名稱 {。
 * 這些字可以疊好幾層（time ! …、do { …），疊幾層都去掉；去掉之後才是變數設定與真正的指令。
 */
function prefixLength(words) {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (BASH_RESERVED.has(word)) i++;
    else if (word === 'time') { i += words[i + 1] === '-p' ? 2 : 1; if (words[i] === '--') i++; }
    else if (word === 'function') i += 2;
    else if (word === 'coproc') i += words[i + 2] === '{' ? 2 : 1;
    else break;
  }
  return Math.min(i, words.length);
}

/**
 * 從 s[i] 開始拆，結果放進 out。stopAtParen 為 true 時拆到沒有配對的 ) 為止（$(…) 的內容），end 指向那個 )。
 * @returns {{ ok: boolean, end: number }}
 */
function scan(s, start, mode, depth, out, stopAtParen) {
  if (depth > MAX_DEPTH) return { ok: false, end: s.length };
  let i = start;
  let ok = true;
  let parens = 0;
  let cmd = newCommand();
  let word = null;
  const heredocs = [];
  let previous;
  /** 剛結束的指令（沒有內容時是 undefined）；pipedGroup 是 | 前面那段是一組指令的結尾（}、)、done、fi、esac）。 */
  let ended;
  let pipedGroup = false;
  let piped = false;
  /** 還沒結束的 case 有幾層；inPattern 是正在讀 case 的 pattern（a|b) 的 ) 是 pattern 的結尾，不是括號）。 */
  let cases = 0;
  let inPattern = false;

  const append = (text, quoted) => {
    if (word === null) word = { text: '', quotedAt: Infinity };
    if (quoted && word.quotedAt === Infinity) word.quotedAt = word.text.length;
    word.text += text;
  };
  const endWord = () => {
    if (word === null) return;
    const w = word;
    word = null;
    if (cmd.expect === 'heredoc') {
      heredocs.push({ delimiter: w.text, quoted: w.quotedAt !== Infinity, strip: cmd.strip, owner: cmd });
      cmd.expect = null;
    } else if (cmd.expect === 'herestring') {
      cmd.stdin = (cmd.stdin ?? '') + w.text;
      cmd.stdinLive = true;
      cmd.expect = null;
    } else if (cmd.expect) {
      cmd.redirects.push({ op: cmd.expect, target: w.text });
      cmd.expect = null;
    } else if (mode === 'bash' && prefixLength(cmd.words) === cmd.words.length) {
      // 陣列元素的設定（X[0]=…）也算：設不成功時 bash 只印錯誤，後面的指令照樣執行。索引可以有引號與反斜線（X["0"]=、X['k']=、X[\0]=），
      // 名稱與 [ 沒有引號就算；沒有索引時名稱與 = 都要沒有引號（"X"=1、X"=1" 是指令）。
      // 索引裡可以有換行（X[$'\n']=1）。
      const match = /^([A-Za-z_][A-Za-z0-9_]*)(\[[\s\S]*?\])?\+?=/.exec(w.text);
      if (match && (match[2] ? match[1].length + 1 : match[0].length) <= w.quotedAt) cmd.assigns.push({ name: match[1], value: w.text.slice(match[0].length) });
      else {
        // X[1 + 2]=1、X[ 0 ]=1、X[1>0]=1：bash 讀索引時會跨過空白與運算子，整段仍是設定；這裡拆成好幾個字，看不出來，當成拆不開。
        // 只看 [ 在這個字裡沒關的：(( a[1]++ ))、x=( a[0] ) 照常拆；case 的 pattern（v[0-9]*)）不是設定。
        if (!inPattern && /^[A-Za-z_][A-Za-z0-9_]*\[[^\]]*$/.test(w.text) && w.text.indexOf('[') < w.quotedAt) ok = false;
        cmd.words.push(w.text);
      }
      if (w.text === 'esac' && w.quotedAt === Infinity && cases > 0) { cases--; inPattern = false; }
    } else {
      cmd.words.push(w.text);
      const at = prefixLength(cmd.words);
      if (mode === 'bash' && w.text === 'in' && w.quotedAt === Infinity && cmd.words.length === at + 3 && cmd.words[at] === 'case') { cases++; inPattern = true; }
    }
  };
  const endCommand = () => {
    endWord();
    cmd.expect = null;
    const done = finish(cmd, mode);
    ended = done;
    if (done) {
      if (piped && previous) done.stdinFrom = previous;
      if (piped && pipedGroup) done.stdinGroup = true;
      out.push(done);
      previous = done;
      cmd.done = done;
    }
    piped = false;
    cmd = newCommand();
  };
  /** | 的左邊結束：一組指令的結尾去掉保留字後沒有內容，那一組的輸出全都接過去。 */
  const pipe = () => { piped = true; pipedGroup = !ended; };
  /** 執行得到的一段（$(…) 等）：遞迴拆開，字裡留 UNKNOWN。 */
  const substitute = (from, closer) => {
    if (closer === ')') {
      const inner = scan(s, from, mode, depth + 1, out, true);
      if (!inner.ok || s[inner.end] !== ')') { ok = false; return s.length; }
      return inner.end + 1;
    }
    return s.length;
  };
  const nested = (text, innerMode) => {
    const inner = scan(text, 0, innerMode, depth + 1, out, false);
    if (!inner.ok) ok = false;
  };

  while (i < s.length && ok) {
    const c = s[i];
    const next = s[i + 1];

    // 換行：結束這一行的指令，接著讀 heredoc 的內容。
    if (c === '\n' || (c === '\r' && next === '\n')) {
      endCommand();
      i += c === '\r' ? 2 : 1;
      while (heredocs.length) {
        const doc = heredocs.shift();
        const body = readHeredoc(s, i, doc, mode);
        // heredoc 的內容是那個指令的輸入：bash <<'EOF' … 的內容就是要執行的指令，交給呼叫端判斷。
        if (doc.owner.done) {
          doc.owner.done.stdin = (doc.owner.done.stdin ?? '') + body.text;
          if (!doc.quoted) doc.owner.done.stdinLive = true;
        }
        if (!doc.quoted && mode === 'bash') expandOnly(body.text, depth, out, (bad) => { if (bad) ok = false; });
        if (!doc.quoted && mode === 'pwsh') expandOnly(body.text, depth, out, (bad) => { if (bad) ok = false; }, 'pwsh');
        i = body.end;
      }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }

    if (mode === 'bash') {
      if (c === '#' && word === null) { i = skipToEol(s, i); continue; }
      if (c === '\\') {
        if (next === '\n') { i += 2; continue; }
        if (next === '\r' && s[i + 2] === '\n') { i += 3; continue; }
        if (next === undefined) { i++; continue; }
        append(next, true); i += 2; continue;
      }
      if (c === "'") {
        const end = s.indexOf("'", i + 1);
        if (end < 0) { ok = false; break; }
        append(s.slice(i + 1, end), true); i = end + 1; continue;
      }
      if (c === '$' && next === "'") {
        const r = readAnsiC(s, i + 2);
        if (!r) { ok = false; break; }
        append(r.text, true); i = r.end; continue;
      }
      if (c === '"') {
        const r = readDouble(s, i + 1, depth, out, 'bash');
        if (!r.ok) { ok = false; break; }
        append(r.text, true); i = r.end; continue;
      }
      if (c === '`') {
        const r = readBacktick(s, i + 1);
        if (!r) { ok = false; break; }
        nested(r.inner, 'bash');
        append(UNKNOWN, false); i = r.end; continue;
      }
      if (c === '$' && next === '(' && s[i + 2] === '(') {
        const end = matchParens(s, i + 1);
        if (end < 0) { ok = false; break; }
        expandOnly(s.slice(i + 3, end - 1), depth, out, (bad) => { if (bad) ok = false; });
        commandsInArithmetic(s.slice(i + 2, end), depth, out);
        append(s.slice(i, end + 1), false); i = end + 1; continue;
      }
      if (c === '$' && next === '(') { i = substitute(i + 2, ')'); append(UNKNOWN, false); continue; }
      if (c === '$' && next === '{') {
        const end = matchBraces(s, i + 1);
        if (end < 0) { ok = false; break; }
        expandOnly(s.slice(i + 2, end), depth, out, (bad) => { if (bad) ok = false; });
        append(s.slice(i, end + 1), false); i = end + 1; continue;
      }
      // (( … ))：算術，裡面的 << 是位移、不是 heredoc。也可能是兩層括號的子 shell，內容照樣當指令拆開看。
      if (c === '(' && next === '(' && word === null) {
        const end = matchParens(s, i);
        if (end < 0) { ok = false; break; }
        endCommand();
        const inner = scan(s.slice(i + 1, end).replace(/<</g, '  '), 0, 'bash', depth + 1, out, false);
        if (!inner.ok) { ok = false; break; }
        i = end + 1; continue;
      }
      if ((c === '<' || c === '>') && next === '(') { endWord(); i = substitute(i + 2, ')'); append(UNKNOWN, false); continue; }
      if (c === '&' && next === '>') {
        endWord(); i += 2; if (s[i] === '>') i++;
        cmd.expect = '>'; continue;
      }
      if (c === '<' || c === '>') {
        if (word && /^\d+$/.test(word.text) && word.quotedAt === Infinity) word = null; else endWord();
        i++;
        if (c === '<' && s[i] === '<') {
          i++;
          if (s[i] === '<') { i++; cmd.expect = 'herestring'; continue; }
          cmd.strip = s[i] === '-';
          if (cmd.strip) i++;
          cmd.expect = 'heredoc';
          continue;
        }
        let op = c;
        if (c === '>' && s[i] === '>') { op = '>>'; i++; }
        if (s[i] === '&') { op += '&'; i++; }
        else if (s[i] === '|' && c === '>') i++;
        else if (c === '<' && s[i] === '>') { op = '<>'; i++; }
        cmd.expect = op;
        continue;
      }
      if (inPattern && c === '(' && word === null) { i++; continue; }
      if (c === ';' || c === '&' || c === '|') {
        if (c === ';' && (next === ';' || next === '&') && cases > 0) { endCommand(); inPattern = true; i += s[i + 2] === '&' ? 3 : 2; continue; }
        endCommand();
        if (c === '|' && next !== '|') pipe();
        i += (next === c || (c === '|' && next === '&') || (c === ';' && next === '&')) ? 2 : 1; continue;
      }
      if (c === '(') { endCommand(); parens++; i++; continue; }
      if (c === ')') {
        // 先收掉前面的字：esac) 的 esac 會結束 case，這個 ) 就是外面的括號。
        endWord();
        if (inPattern) { endCommand(); inPattern = false; i++; continue; }
        if (parens === 0 && stopAtParen) { endCommand(); return { ok, end: i }; }
        endCommand(); if (parens > 0) parens--; i++; continue;
      }
      append(c, false); i++; continue;
    }

    if (mode === 'pwsh') {
      if (c === '<' && next === '#') {
        const end = s.indexOf('#>', i + 2);
        if (end < 0) { ok = false; break; }
        i = end + 2; continue;
      }
      if (c === '#' && word === null) { i = skipToEol(s, i); continue; }
      if (c === '`') {
        if (next === '\n') { i += 2; continue; }
        if (next === '\r' && s[i + 2] === '\n') { i += 3; continue; }
        if (next === undefined) { i++; continue; }
        append(next, true); i += 2; continue;
      }
      if (c === '@' && (next === "'" || next === '"') && /^[ \t]*\r?\n/.test(s.slice(i + 2))) {
        const r = readHereString(s, i, next);
        if (!r) { ok = false; break; }
        if (next === '"') expandOnly(r.text, depth, out, (bad) => { if (bad) ok = false; }, 'pwsh');
        append(next === '"' ? UNKNOWN : r.text, true); i = r.end; continue;
      }
      if (c === "'") {
        let j = i + 1; let text = '';
        for (;;) {
          const end = s.indexOf("'", j);
          if (end < 0) { ok = false; break; }
          text += s.slice(j, end);
          if (s[end + 1] === "'") { text += "'"; j = end + 2; continue; }
          j = end + 1; break;
        }
        if (!ok) break;
        append(text, true); i = j; continue;
      }
      if (c === '"') {
        const r = readDouble(s, i + 1, depth, out, 'pwsh');
        if (!r.ok) { ok = false; break; }
        append(r.text, true); i = r.end; continue;
      }
      if ((c === '$' || c === '@') && next === '(') { i = substitute(i + 2, ')'); append(UNKNOWN, false); continue; }
      if (c === '$' && next === '{') {
        const end = s.indexOf('}', i + 2);
        if (end < 0) { ok = false; break; }
        append(s.slice(i, end + 1), false); i = end + 1; continue;
      }
      if (c === '>') {
        if (word && /^(\d+|\*)$/.test(word.text) && word.quotedAt === Infinity) word = null; else endWord();
        i++;
        let op = '>';
        if (s[i] === '>') { op = '>>'; i++; }
        if (s[i] === '&') { op += '&'; i++; }
        cmd.expect = op;
        continue;
      }
      if (c === ';' || c === '&' || c === '|') { endCommand(); if (c === '|' && next !== '|') pipe(); i += next === c ? 2 : 1; continue; }
      if (c === '{' || c === '}') { endCommand(); i++; continue; }
      if (c === '(') { endCommand(); parens++; i++; continue; }
      if (c === ')') {
        if (parens === 0 && stopAtParen) { endCommand(); return { ok, end: i }; }
        endCommand(); if (parens > 0) parens--; i++; continue;
      }
      append(c, false); i++; continue;
    }

    // cmd.exe
    if (c === '^') {
      if (next === '\n') { i += 2; continue; }
      if (next === undefined) { i++; continue; }
      append(next, true); i += 2; continue;
    }
    if (c === '"') {
      const end = s.indexOf('"', i + 1);
      const stop = end < 0 ? s.length : end;
      append(s.slice(i + 1, stop), true); i = end < 0 ? s.length : end + 1; continue;
    }
    if (c === '>' || c === '<') {
      if (word && /^\d$/.test(word.text) && word.quotedAt === Infinity) word = null; else endWord();
      i++;
      let op = c;
      if (s[i] === c) { op += c; i++; }
      if (s[i] === '&') { op += '&'; i++; }
      cmd.expect = op;
      continue;
    }
    if (c === '&' || c === '|') { endCommand(); if (c === '|' && next !== '|') pipe(); i += next === c ? 2 : 1; continue; }
    if (c === '(') { endCommand(); parens++; i++; continue; }
    if (c === ')') { endCommand(); if (parens > 0) parens--; i++; continue; }
    append(c, false); i++;
  }
  if (!ok) return { ok: false, end: s.length };
  if (cmd.expect === 'heredoc') { ok = false; }
  endCommand();
  if (stopAtParen) return { ok: false, end: s.length };
  // 最後一行後面的 heredoc 沒有內容：bash 會警告但照跑，當成拆得完。
  return { ok, end: s.length };
}

function newCommand() {
  return { words: [], assigns: [], redirects: [], expect: null, strip: false, stdin: undefined, done: undefined };
}

/** 一個指令拆完：去掉 bash 的保留字、PowerShell 的 $env:X = 值。沒有內容時回傳 undefined。 */
function finish(cmd, mode) {
  let words = cmd.words;
  const assigns = [...cmd.assigns];
  if (mode === 'bash') {
    words = words.slice(prefixLength(words));
  }
  if (mode === 'pwsh' && words[0]?.startsWith('$')) {
    // $env:X = 值、$env:X=值、$env:X =值 都是設定變數。
    const match = /^\$(?:env:)?([A-Za-z_][\w]*)([+\-*/]?=)?(.*)$/i.exec(words[0]);
    const operator = match?.[2] ? match[3] : /^[+\-*/]?=/.exec(words[1] ?? '')?.[0];
    if (match && operator !== undefined) {
      const rest = match[2] ? [match[3], ...words.slice(1)] : [words[1].slice(operator.length), ...words.slice(2)];
      assigns.push({ name: match[1], value: rest.filter(Boolean).join(' ') });
      // 右邊可以是會執行的指令（$x = git push …），留下來照樣檢查。
      words = rest.filter(Boolean);
    }
  }
  if (!words.length && !assigns.length && !cmd.redirects.length && cmd.stdin === undefined) return undefined;
  const done = { words, assigns, redirects: cmd.redirects, stdin: cmd.stdin };
  if (cmd.stdinLive) done.stdinLive = true;
  return done;
}

function skipToEol(s, i) {
  const end = s.indexOf('\n', i);
  return end < 0 ? s.length : end;
}

/** $'…'：處理常見的跳脫，其餘照原字。 */
function readAnsiC(s, i) {
  let text = '';
  while (i < s.length) {
    const c = s[i];
    if (c === "'") return { text, end: i + 1 };
    if (c === '\\' && i + 1 < s.length) {
      const e = s[i + 1];
      text += { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', e: '\x1b', a: '\x07', b: '\b', v: '\v', f: '\f' }[e] ?? e;
      i += 2; continue;
    }
    text += c; i++;
  }
  return undefined;
}

/** 雙引號裡：bash 的 \ 只跳脫 $ ` " \ 與換行；PowerShell 用 ` 跳脫、"" 是一個引號。$(…)、`…` 照樣拆開執行的內容。 */
/**
 * $(( 開頭的不一定是算術：$((cd sub && git push) 2>&1) 是指令替換包著子 shell。內容（含裡面那層括號）另外當指令拆開看，
 * << 是位移、不當 heredoc。拆不開的是一般的算術（$(( (a+b) * 2 ))），不算拆不開的指令。
 */
function commandsInArithmetic(text, depth, out) {
  const found = [];
  if (scan(text.replace(/<</g, '  '), 0, 'bash', depth + 1, found, false).ok) out.push(...found);
}

function readDouble(s, i, depth, out, mode) {
  let text = '';
  while (i < s.length) {
    const c = s[i];
    const next = s[i + 1];
    if (c === '"') {
      if (mode === 'pwsh' && next === '"') { text += '"'; i += 2; continue; }
      return { ok: true, text, end: i + 1 };
    }
    if (mode === 'bash' && c === '\\') {
      if (next === '\n') { i += 2; continue; }
      if (next === '$' || next === '`' || next === '"' || next === '\\') { text += next; i += 2; continue; }
      text += c; i++; continue;
    }
    if (mode === 'pwsh' && c === '`') {
      if (next === undefined) { i++; continue; }
      text += next; i += 2; continue;
    }
    if (mode === 'bash' && c === '`') {
      const r = readBacktick(s, i + 1);
      if (!r) return { ok: false };
      const inner = scan(r.inner, 0, 'bash', depth + 1, out, false);
      if (!inner.ok) return { ok: false };
      text += UNKNOWN; i = r.end; continue;
    }
    if (c === '$' && next === '(' && !(mode === 'bash' && s[i + 2] === '(')) {
      const inner = scan(s, i + 2, mode, depth + 1, out, true);
      if (!inner.ok || s[inner.end] !== ')') return { ok: false };
      text += UNKNOWN; i = inner.end + 1; continue;
    }
    if (c === '$' && next === '(') {
      const end = matchParens(s, i + 1);
      if (end < 0) return { ok: false };
      let bad = false;
      expandOnly(s.slice(i + 3, end - 1), depth, out, (result) => { bad = result; });
      if (bad) return { ok: false };
      commandsInArithmetic(s.slice(i + 2, end), depth, out);
      text += s.slice(i, end + 1); i = end + 1; continue;
    }
    if (c === '$' && next === '{' && mode === 'bash') {
      const end = matchBraces(s, i + 1);
      if (end < 0) return { ok: false };
      let bad = false;
      expandOnly(s.slice(i + 2, end), depth, out, (result) => { bad = result; });
      if (bad) return { ok: false };
      text += s.slice(i, end + 1); i = end + 1; continue;
    }
    text += c; i++;
  }
  return { ok: false };
}

/** `…`：找到配對的反引號，內容去掉 \` \\ \$ 的跳脫。 */
function readBacktick(s, i) {
  let inner = '';
  while (i < s.length) {
    const c = s[i];
    if (c === '\\' && (s[i + 1] === '`' || s[i + 1] === '\\' || s[i + 1] === '$')) { inner += s[i + 1]; i += 2; continue; }
    if (c === '`') return { inner, end: i + 1 };
    inner += c; i++;
  }
  return undefined;
}

/** s[i] 是 (：回傳配對的 ) 的位置，跳過引號裡的括號；找不到回傳 -1。 */
function matchParens(s, i) {
  let level = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { i++; continue; }
    if (c === "'") { const end = s.indexOf("'", i + 1); if (end < 0) return -1; i = end; continue; }
    if (c === '"') { const end = closingQuote(s, i + 1); if (end < 0) return -1; i = end; continue; }
    if (c === '(') level++;
    else if (c === ')') { level--; if (level === 0) return i; }
  }
  return -1;
}

/** s[i] 是 {：回傳配對的 } 的位置；找不到回傳 -1。 */
function matchBraces(s, i) {
  let level = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { i++; continue; }
    if (c === "'") { const end = s.indexOf("'", i + 1); if (end < 0) return -1; i = end; continue; }
    if (c === '"') { const end = closingQuote(s, i + 1); if (end < 0) return -1; i = end; continue; }
    if (c === '{') level++;
    else if (c === '}') { level--; if (level === 0) return i; }
  }
  return -1;
}

function closingQuote(s, i) {
  for (; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === '"') return i;
  }
  return -1;
}

/** heredoc 的內容：從 i 讀到只有結束字的那一行（<<- 先去掉行首的 tab）；讀到結尾都沒有就到結尾為止。 */
function readHeredoc(s, i, doc) {
  const lines = [];
  while (i < s.length) {
    let end = s.indexOf('\n', i);
    if (end < 0) end = s.length;
    let line = s.slice(i, end).replace(/\r$/, '');
    if (doc.strip) line = line.replace(/^\t+/, '');
    i = Math.min(end + 1, s.length);
    if (line === doc.delimiter) return { text: lines.join('\n'), end: i };
    lines.push(line);
  }
  return { text: lines.join('\n'), end: s.length };
}

/** PowerShell 的 here-string：@' 或 @" 換行開始，到行首的 '@ 或 "@ 為止。 */
function readHereString(s, i, quote) {
  const startLine = s.indexOf('\n', i);
  const closer = new RegExp(`\\r?\\n${quote}@`, 'g');
  closer.lastIndex = startLine;
  const match = closer.exec(s);
  if (!match) return undefined;
  return { text: s.slice(startLine + 1, match.index), end: match.index + match[0].length };
}

/** 沒加引號的 heredoc、可展開的 here-string：裡面的 $(…)、`…` 會被執行，拆開來看。 */
function expandOnly(text, depth, out, done, mode = 'bash') {
  let bad = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (mode === 'bash' && c === '\\') { i++; continue; }
    if (mode === 'pwsh' && c === '`') { i++; continue; }
    if (c === '$' && text[i + 1] === '(' && !(mode === 'bash' && text[i + 2] === '(')) {
      const inner = scan(text, i + 2, mode, depth + 1, out, true);
      if (!inner.ok || text[inner.end] !== ')') { bad = true; break; }
      i = inner.end;
    } else if (mode === 'bash' && c === '$' && text[i + 1] === '(') {
      // $((…))：裡面的 $(…) 照樣往下找；整段也可能是 $((指令) …)。
      const end = matchParens(text, i + 1);
      if (end >= 0) commandsInArithmetic(text.slice(i + 2, end), depth, out);
    } else if (mode === 'bash' && c === '`') {
      const r = readBacktick(text, i + 1);
      if (!r) { bad = true; break; }
      const inner = scan(r.inner, 0, 'bash', depth + 1, out, false);
      if (!inner.ok) { bad = true; break; }
      i = r.end - 1;
    }
  }
  done(bad);
}
