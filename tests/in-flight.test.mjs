// tools/in-flight.mjs 的測試：開場摘要的各段（〈現在在哪裡〉、開著的 PR、推了分支卻沒開 PR 的）（D-015 第 4 點）。
// 要連 GitHub 的部分（gh、git fetch）不在這裡測，這裡測從資料變成文字的函式。
// 執行：node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nowRows, parsePulls, renderNow, repoSlug, strayBranches } from '../tools/in-flight.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const slug = 'owner/repo';
const pull = (number, extra = {}) => ({
  number, title: `PR ${number}`, updated_at: `2026-12-${String(number).padStart(2, '0')}T00:00:00Z`, draft: false,
  user: { login: 'owner' }, head: { ref: `claude/b${number}`, repo: { full_name: slug } }, body: '交接單', ...extra,
});

describe('in-flight：PR 列表', () => {
  test('由新到舊；repo 擁有者開的才算 mine（帳號不分大小寫）', () => {
    const json = JSON.stringify([pull(3), pull(5, { user: { login: 'Owner' } }), pull(4, { user: { login: 'someone' } })]);
    const { prs, complete } = parsePulls(json, { slug, owner: 'owner' });
    assert.deepEqual(prs.map((pr) => [pr.number, pr.mine]), [[5, true], [4, false], [3, true]]);
    assert.equal(complete, true);
  });

  test('fork 開的 PR 不算這個 repo 的分支；說明是 null 也行', () => {
    const json = JSON.stringify([pull(1, { head: { ref: 'main', repo: { full_name: 'other/repo' } }, body: null }), pull(2, { head: { ref: 'x', repo: null } })]);
    const { prs } = parsePulls(json, { slug, owner: 'owner' });
    assert.deepEqual(prs.map((pr) => [pr.number, pr.branch, pr.body]), [[2, '', '交接單'], [1, '', '']]);
  });

  test('滿 100 個：列表不完整（不給下一個決定編號）', () => {
    const json = JSON.stringify(Array.from({ length: 100 }, (_, i) => pull(i + 1)));
    assert.equal(parsePulls(json, { slug, owner: 'owner' }).complete, false);
  });

  test('格式不對：丟錯', () => assert.throws(() => parsePulls('{"message":"Bad credentials"}', { slug, owner: 'owner' }), /格式不對/));

  test('origin 的網址', () => {
    assert.equal(repoSlug('https://github.com/owner/repo.git'), 'owner/repo');
    assert.equal(repoSlug('git@github.com:owner/repo'), 'owner/repo');
    assert.equal(repoSlug('https://example.com/owner/repo'), undefined);
  });
});

describe('in-flight：推了分支卻沒開 PR 的', () => {
  test('扣掉 main 與有開著 PR 的分支', () => {
    const { prs } = parsePulls(JSON.stringify([pull(1), pull(2, { head: { ref: 'claude/fork', repo: { full_name: 'other/repo' } } })]), { slug, owner: 'owner' });
    assert.deepEqual(strayBranches(['main', 'claude/b1', 'claude/old', 'claude/fork'], prs), ['claude/fork', 'claude/old']);
  });
});

describe('in-flight：現在在哪裡', () => {
  const roadmap = [
    '# 路線圖', '', '## 現在在哪裡', '', '| 工作 | 狀態 | 下一步 | 等誰 | 入口 |', '|---|---|---|---|---|',
    '| 甲 | 實作中 | 第 2 段（[D-001](decisions/D-001.md)）a\\|b | AI | [入口](plans/a.md) |',
    '| 乙 | 規劃中 | 還沒排 | 使用者 | [入口](plans/b.md) |', '', '## 等觸發點', '', '| 丙 | x | y |', '',
  ].join('\n');

  test('只讀那一節的表，連結只留文字，跳脫的 | 還原', () => {
    assert.deepEqual(nowRows(roadmap), [
      { work: '甲', status: '實作中', next: '第 2 段（D-001）a|b', who: 'AI' },
      { work: '乙', status: '規劃中', next: '還沒排', who: '使用者' },
    ]);
  });

  test('一項一行，下一步太長截斷；找不到那一節說一聲', () => {
    const text = renderNow([{ work: '甲', status: '實作中', next: '很長'.repeat(50), who: 'AI' }], 10);
    assert.equal(text.split('\n').length, 2);
    assert.match(text, /^ {2}甲｜實作中｜等 AI：(很長){4}很…$/m);
    assert.match(renderNow(nowRows('# 沒有那一節')), /找不到〈現在在哪裡〉/);
  });

  test('repo 裡真的 roadmap 讀得到，每一項都有狀態', () => {
    const rows = nowRows(readFileSync(join(REPO, 'docs', 'roadmap.md'), 'utf8'));
    assert.ok(rows.length > 0);
    for (const row of rows) assert.ok(row.work && row.status && row.who, JSON.stringify(row));
  });
});
