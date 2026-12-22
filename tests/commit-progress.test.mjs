// tools/commit-progress.mjs 的測試：讀提交訊息最後的 Step、Next、Avoid、Leak-Read（docs/plans/ai-collab.md〈4. 工作包與接力卡〉）。
// git hook 實際擋不擋在 tests/leak-scan.test.mjs。執行：node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isPlainMergeMessage, isSquashMessage, parseProgress, stripComments, latestProgress } from '../tools/commit-progress.mjs';

const TRAILERS = 'Co-Authored-By: Claude <x>\nClaude-Session: https://claude.ai/code/session_x';

describe('parseProgress', () => {
  test('四行都讀得到，後面接別的行、中間隔空行、CRLF 都一樣', () => {
    const block = 'Step: 2/5\nNext: wire alerts, start in draw()\nAvoid: setInterval drops frames\nLeak-Read: clean';
    const expected = { step: { at: 2, of: 5 }, next: 'wire alerts, start in draw()', avoid: 'setInterval drops frames', clean: true, problems: [], misplaced: [] };
    for (const message of [`T\n\nbody text\n\n${block}`, `T\n\n${block}\n${TRAILERS}\n`, `T\n\n${block}\n\n${TRAILERS}\n\n`, `T\n\n${TRAILERS}\n\n${block}`]) {
      assert.deepEqual(parseProgress(message), expected);
      assert.deepEqual(parseProgress(message.replaceAll('\n', '\r\n')), expected);
    }
  });
  test('縮排的續行接在前一行後面', () => {
    assert.equal(parseProgress('T\n\nStep: 1/2\nNext: wire\n  the chart').next, 'wire the chart');
  });
  test('小改動：什麼都沒寫、只寫 Leak-Read、沒有 Step 卻有 Next，都不算錯', () => {
    for (const message of ['T', 'T\n\nbody', '', 'T\n\nNext: x', `T\n\n${TRAILERS}`]) {
      const { step, clean, problems, misplaced } = parseProgress(message);
      assert.deepEqual({ step, clean, problems, misplaced }, { step: undefined, clean: false, problems: [], misplaced: [] }, message);
    }
    assert.equal(parseProgress('T\n\nLeak-Read: clean').clean, true);
  });
  test('Step 的格式：第幾步/共幾步，不比總數大', () => {
    for (const good of ['1/1', '5/5', '10/12']) assert.deepEqual(parseProgress(`T\n\nStep: ${good}\nNext: x`).problems, [], good);
    for (const bad of ['', '2', '2-5', '0/5', '2/0', '6/5', '10/9', '2/5 done', 'two/five', '2 / 5', '-1/5']) {
      const found = parseProgress(`T\n\nStep: ${bad}\nNext: x`);
      assert.equal(found.problems.length, 1, bad);
      assert.equal(found.step, undefined, bad);
    }
    // 大小寫、全形照樣認得：不會因為寫法不同就靜靜不查。
    for (const line of ['step: 2/5', 'STEP:2/5', 'Step：2/5', 'Step： ２／５']) assert.match(parseProgress(`T\n\n${line}`).problems[0], /要有 Next:/, line);
  });
  test('Next 只在還沒到最後一步時要求，空的不算有寫', () => {
    assert.match(parseProgress('T\n\nStep: 4/5').problems[0], /要有 Next:/);
    assert.match(parseProgress('T\n\nStep: 4/5\nNext:   ').problems[0], /要有 Next:/);
    assert.deepEqual(parseProgress('T\n\nStep: 5/5').problems, []);
  });
  test('同一行寫兩次是錯：看不出哪個才對', () => {
    assert.deepEqual(parseProgress('T\n\nStep: 1/1\nStep: 1/1').problems, ['Step: 只能寫一行']);
    const twice = parseProgress('T\n\nLeak-Read: clean\nLeak-Read: clean');
    assert.equal(twice.clean, false);
  });
  test('Leak-Read 只認 clean', () => {
    for (const bad of ['', 'Clean', 'clean.', 'cleaned', '2 findings', 'not clean']) {
      const found = parseProgress(`T\n\nLeak-Read: ${bad}`);
      assert.equal(found.clean, false, bad);
      assert.equal(found.problems.length, 1, bad);
    }
  });
  test('不在最後那幾段的不算，另外列出來', () => {
    for (const [message, misplaced] of [
      ['T\nStep: 1/1', ['Step']],
      ['Step: 1/1', ['Step']],
      ['T\n\nbody\nLeak-Read: clean', ['Leak-Read']],
      ['T\n\nNote: a sentence\nthat goes on\nLeak-Read: clean', ['Leak-Read']],
      ['T\n\n  indented code\nLeak-Read: clean', ['Leak-Read']],
      ['T\n\nNext: is only a word here\nAvoid: too\n\nmore text', []],
      ['T\n\nStep: 1/1\nLeak-Read: clean\n\nmore text', ['Step', 'Leak-Read']],
    ]) {
      const found = parseProgress(message);
      assert.deepEqual(found.misplaced, misplaced, message);
      assert.equal(found.step, undefined);
      assert.equal(found.clean, false);
    }
  });
  test('squash 合併的訊息：好幾則接在一起，不算錯', () => {
    const one = (title, step) => `* ${title}\n\nbody\n\nStep: ${step}/2\nNext: x\nLeak-Read: clean\n\n${TRAILERS}`;
    const joined = `feat: x (#1)\n\n${one('first', 1)}\n\n${one('second', 2)}`;
    assert.deepEqual(parseProgress(joined).step, { at: 2, of: 2 });
    assert.deepEqual(parseProgress(joined).problems, []);
    assert.deepEqual(parseProgress(`${joined}\n\n---------\n\nCo-authored-by: Claude <x>`).problems, []);
  });
  test('錯誤的句子不帶訊息的內容', () => {
    const { problems } = parseProgress('T\n\nStep: zebra\nLeak-Read: quill');
    assert.equal(problems.length, 2);
    assert.equal(/zebra|quill/.test(problems.join()), false);
  });
});

test('latestProgress：最近一筆帶 Step: 的；比它新、讀不懂的另外算', () => {
  const at = (...messages) => latestProgress(messages.map((message) => ({ message })));
  const done = 'T\n\nStep: 2/5\nNext: a\nAvoid: b\nLeak-Read: clean';
  assert.deepEqual(at('fix', done, 'T\n\nStep: 3/5\nNext: c'), { index: 1, step: { at: 2, of: 5 }, next: 'a', avoid: 'b', unread: 0, highest: 3 });
  assert.deepEqual(at(), { index: -1, step: undefined, next: undefined, avoid: undefined, unread: 0, highest: 0 });
  assert.equal(at('fix', 'fix').index, -1);
  // 讀不懂的：格式錯、寫在內文；比最近那筆舊的不算。
  assert.equal(at('T\n\nStep: three', 'T\n\nStep: 3/5\n\nnote', 'T\n\nLeak-Read: maybe', done, 'T\n\nStep: x').unread, 2);
  assert.equal(at('T\n\nStep: 9/5').index, -1);
});

test('isSquashMessage：標題最後是 (#PR 編號)', () => {
  for (const message of ['feat: x (#12)', '\nfeat: x (#12)\r\n\n* a']) assert.equal(isSquashMessage(message), true, message);
  for (const message of ['', 'feat: x', 'feat (#12) x', 'feat: x (12)', 'feat: x\n\nsee y (#12)']) assert.equal(isSquashMessage(message), false, message);
});

test('stripComments：註解行與剪刀線以下拿掉', () => {
  assert.equal(stripComments('T\n# c\nb\n# ------------------------ >8 ------------------------\ndiff'), 'T\n\nb\n');
});

test('isPlainMergeMessage：只有 git 寫的那一行，後面只接 AI 的署名', () => {
  const good = ["Merge branch 'main'", "Merge branch 'main' into claude/x", "Merge remote-tracking branch 'origin/main' into x\n", "Merge branch 'x' of https://github.com/a/b into x", "Merge branch 'x' of github.com:a/b", "Merge branch 'x' of git@github.com:a/b", "Merge branch 'main' of ssh://git@github.com/a/b into x",
    "Merge commit '0123abc' into x", `Merge branch 'main'\n\nCo-Authored-By: Claude Opus 5.6 <x>\nClaude-Session: https://claude.ai/code/session_x\n`];
  const bad = ['', 'Merge main', "Merge branch 'main' into x, note", "Merge branch 'a note about someone'", "Merge branch '某人的說明'", "Merge branch 'main' into 某人", "Merge branch 'main'\n\nnote", "Merge branch 'main'\n\nCo-Authored-By: Zebra Quill <x>",
    "Merge branch 'main'\n\nCo-Authored-By: Claude for Zebra Quill <x>", "Merge branch 'main'\n\nCo-Authored-By: Claude by Quill <x>", "note\nMerge branch 'main'",
    "Merge branch 'x' of https://home.example/a/b", "Merge branch 'x' of /srv/someone/repo", "Merge branch 'x' of github.com:a/b/note", "Merge branch 'main'\n\nClaude-Session: https://claude.ai/a-note-about-someone"];
  for (const message of good) assert.equal(isPlainMergeMessage(message), true, message);
  for (const message of bad) assert.equal(isPlainMergeMessage(message), false, message);
});
