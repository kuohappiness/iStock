// 主機上跑得好不好的紀錄與每天的摘要（docs/tasks/linux-host.md 第 2 段的試跑）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { createDiary, keepDiary } from '../src/platform/linux/manager/diary.ts';
import type { ServerState } from '../src/platform/linux/manager/supervisor.ts';
import type { ProcessSample } from '../src/platform/types.ts';
import { tempDir } from './harness.ts';
import { until } from './server-harness.ts';

const linux = { skip: process.platform === 'linux' ? false : '只在 Linux 跑' };
const MB = 1024 * 1024;
const proc = (pid: number, mb: number, cpuMs: number): ProcessSample => ({ pid, privateBytes: mb * MB, cpuMs });

test('每天一行：平均、最大、一個核心的百分比、沒回答與自己結束的次數；重開之後接著記，關著的不算', linux, (t) => {
  const file = join(tempDir(t), 'diary.ndjson');
  let at = Date.parse('2026-03-02T22:58:00+08:00');
  const minute = 60_000;
  const diary = createDiary(file, () => at);
  // 22:58：一分鐘用掉 6 秒 CPU（10%）；23:00 起用掉 12 秒（20%）。子程序的加進來。
  diary.look({ pid: 5, processes: [proc(5, 80, 500), proc(6, 20, 500)], answerMs: 12, crashes: 0 });
  at += minute;
  diary.look({ pid: 5, processes: [proc(5, 100, 4000), proc(6, 20, 3000)], answerMs: undefined, crashes: 0 });
  at += minute;
  diary.look({ pid: 5, processes: [proc(5, 140, 19_000)], answerMs: 40.4, crashes: 0 });
  // 換一個程序、用過的時間比較少：這一段不算 CPU。
  at += minute;
  diary.look({ pid: 9, processes: [proc(9, 60, 30_000)], answerMs: 5, crashes: 2 });
  at += minute;
  diary.idle(3);
  at += minute;
  diary.look({ pid: 9, processes: [proc(9, 60, 90_000)], answerMs: 5, crashes: 3 });
  const today = '2026-03-02（到現在）：開著約 0.1 小時；記憶體平均 96、最高 140 MB；CPU 平均 15.0%、最忙的一小時 20.0%（一個核心）；回答最久 40 毫秒、沒回答 1 次；自己結束 3 次、容器開過 1 次';
  assert.deepEqual(diary.summary(), [today]);

  // 過了午夜；存檔每 10 分鐘一次，重開接著用。
  at = Date.parse('2026-03-03T00:05:00+08:00');
  diary.idle(3);
  const again = createDiary(file, () => at);
  assert.deepEqual(again.summary(), [today.replace('（到現在）', ''), '2026-03-03（到現在）：伺服器沒有開；自己結束 0 次、容器開過 1 次']);
  again.idle(1);
  assert.match(again.summary()[1]!, /自己結束 1 次/, '管家重開後次數從 0 算起，不會少算或多算');

  // 只留 14 天；看不懂的行跳過。
  fs.appendFileSync(file, `壞的\n{"at":${at}}\n`);
  at = Date.parse('2026-03-16T23:00:00+08:00');
  const kept = createDiary(file, () => at).summary();
  assert.deepEqual(kept.map((line) => line.slice(0, 10)), ['2026-03-03', '2026-03-16']);
  assert.ok(!kept.join().includes('NaN'));
});

test('子程序結束、時鐘往回走的那一段不算 CPU；次數不會倒扣；一小時一行，最多 10 分鐘存一次', linux, (t) => {
  const file = join(tempDir(t), 'diary.ndjson');
  let at = Date.parse('2026-03-02T10:00:00+08:00');
  const diary = createDiary(file, () => at);
  const saved = fs.readFileSync(file, 'utf8');
  const look = (minutes: number, processes: ProcessSample[], crashes = 0) => { at += minutes * 60_000; diary.look({ pid: 5, processes, answerMs: 1, crashes }); };
  look(1, [proc(5, 50, 1000), proc(6, 50, 50_000)], 2);
  look(1, [proc(5, 50, 2000)], 0);
  look(1, [proc(5, 50, 8000)]);
  look(-1, [proc(5, 50, 9000)]);
  assert.equal(fs.readFileSync(file, 'utf8'), saved, '還沒到 10 分鐘');
  assert.match(diary.summary().join('\n'), /^2026-03-02（到現在）：.*CPU 平均 10\.0%、最忙的一小時 10\.0%.*自己結束 2 次、容器開過 1 次$/);
  look(9, [proc(5, 50, 9000)]);
  const later = fs.readFileSync(file, 'utf8');
  assert.equal(later.split('\n').length, 2, '同一個小時只有一行');
  look(1, [proc(5, 50, 9000)]);
  assert.equal(fs.readFileSync(file, 'utf8'), later, '存過之後再等 10 分鐘');
});

test('每隔一陣子看一次；過了午夜把到前一天為止的印一次；伺服器停了、換了的那一次不算', linux, async (t) => {
  let at = Date.parse('2026-03-02T23:59:00+08:00');
  const now = () => at;
  const diary = createDiary(join(tempDir(t), 'diary.ndjson'), now);
  const server = { state: 'running' as ServerState, pid: 7 as number | undefined, crashes: 0 };
  const said: string[] = [];
  let asked = 0;
  let duringAsk = () => {};
  const stop = keepDiary({ diary, server, now, log: (text) => { said.push(text); }, everyMs: 5, answers: async () => { asked++; duringAsk(); return true; }, sampler: { sample: async (root) => ({ list: [proc(root, 100, 0)] }), close() {} } });
  t.after(stop);
  assert.ok(await until(() => asked >= 3));
  assert.deepEqual(said, []);
  at += 2 * 60_000;
  assert.ok(await until(() => said.length > 0));
  assert.match(said[0]!, /^摘要 2026-03-02：.*記憶體平均 100/);
  const before = asked;
  assert.ok(await until(() => asked > before + 3));
  assert.equal(said.length, 1, '一天印一次，今天的不印');

  duringAsk = () => { server.state = 'off'; };
  const last = asked;
  assert.ok(await until(() => asked > last));
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.equal(asked, last + 1, '關著就不問');
});

test('看到一半換了伺服器、讀不到用量：不算；沒回答的記下來；上一次還沒看完不看下一次；看的時候出錯照樣看下去；停掉就不看', linux, async (t) => {
  const seen: (number | undefined)[] = [];
  let idle = 0;
  const diary = { look: ({ answerMs }: { answerMs: number | undefined }) => { seen.push(answerMs); }, idle: () => { idle++; }, summary: () => [] };
  const server = { state: 'running' as ServerState, pid: 7 as number | undefined, crashes: 0 };
  let list: ProcessSample[] | undefined = [proc(7, 1, 0)];
  let broken = false;
  let answers = async () => true;
  let asked = 0;
  const stop = keepDiary({ diary, server, log() {}, everyMs: 5, answers: () => { asked++; return answers(); }, sampler: { async sample() { if (broken) throw new Error('讀不到'); return list && { list }; }, close() {} } });
  t.after(stop);
  const pause = () => new Promise((resolve) => { setTimeout(resolve, 40); });

  // 每一次都換成另一個程序：全部不算。
  answers = async () => { server.pid = server.pid! + 1; return true; };
  await until(() => idle > 0);
  assert.deepEqual(seen, []);
  list = undefined;
  answers = async () => true;
  await pause();
  assert.deepEqual(seen, []);
  list = [proc(7, 1, 0)];
  answers = async () => false;
  assert.ok(await until(() => seen.length > 0));
  assert.equal(seen[0], undefined);

  broken = true;
  await pause();
  const before = seen.length;
  broken = false;
  assert.ok(await until(() => seen.length > before));

  let done = (_: boolean) => {};
  answers = () => new Promise((resolve) => { done = resolve; });
  await pause();
  const waiting = asked;
  await pause();
  assert.equal(asked, waiting);
  answers = async () => true;
  done(true);
  assert.ok(await until(() => asked > waiting));
  stop();
  await pause();
  const ended = asked;
  await pause();
  assert.equal(asked, ended);
});
