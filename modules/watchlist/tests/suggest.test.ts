// 新增個股那一排的候選清單（suggest.ts）：只打一檔才列候選，打了分隔（空白、逗號、頓號、分號）就當成一串代號。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestQuery } from '../src/suggest.ts';

test('只打一檔：拿那一檔的字去比（去掉前後空白）', () => {
  assert.equal(suggestQuery('910'), '910');
  assert.equal(suggestQuery('  9101 '), '9101');
  assert.equal(suggestQuery('模擬'), '模擬');
});

test('沒打字或打了兩檔以上：不列候選', () => {
  for (const text of ['', '   ', '9101 9102', '9101,9102', '9101，9102', '9101、9102', '9101;9102', '9101\n9102', '9101　9102']) {
    assert.equal(suggestQuery(text), undefined, JSON.stringify(text));
  }
});
