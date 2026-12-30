// 主機上跑得好不好的紀錄與每天的摘要（docs/tasks/linux-host.md 第 2 段的試跑）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { createAdminChannel } from '../src/admin/channel.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { askBarTimes } from '../src/platform/linux/manager/ask-server.ts';
import { BAR_TIME_EDGES, createBarTimes, within95 } from '../src/net/bar-times.ts';
import { createDiary, keepDiary } from '../src/platform/linux/manager/diary.ts';
import { twHolidays } from '../src/platform/linux/manager/hours.ts';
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
  const diary = createDiary(file, () => at, () => at);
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
  const today = '2026-03-02（一）（到現在）：開著約 0.1 小時；記憶體平均 96、最高 140 MB；CPU 平均 15.0%、最忙的一小時 20.0%（一個核心）；回答最久 40 毫秒、沒回答 1 次；K 線多快沒有問到；自己結束 3 次、容器開過 1 次';
  assert.deepEqual(diary.summary(), [today]);

  assert.deepEqual(diary.summary((day) => day === '2026-03-02'), [today.replace('（一）', '（一，休市）')]);

  // 過了午夜；存檔每 10 分鐘一次，重開接著用。
  at = Date.parse('2026-03-03T00:05:00+08:00');
  diary.idle(3);
  const again = createDiary(file, () => at);
  assert.deepEqual(again.summary(), [today.replace('（到現在）', ''), '2026-03-03（二）（到現在）：伺服器沒有在跑；自己結束 0 次、容器開過 1 次']);
  again.idle(1);
  assert.match(again.summary()[1]!, /自己結束 1 次/, '管家重開後次數從 0 算起，不會少算或多算');

  // 看不懂的行跳過；留 14 天的行數，時鐘不準也不刪。
  fs.appendFileSync(file, `壞的\n{"at":${at}}\n`);
  assert.ok(!createDiary(file, () => at + 365 * 86_400_000).summary().join().includes('NaN'));
  assert.equal(createDiary(file, () => at).summary()[0], today.replace('（到現在）', ''), '時鐘快一年的時候也沒有刪掉');
  const row = fs.readFileSync(file, 'utf8').split('\n')[0]!;
  fs.writeFileSync(file, `${row}\n`.repeat(400));
  createDiary(file, () => at);
  const kept = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.equal(kept.length, 14 * 24);
  assert.equal((JSON.parse(kept.at(-1)!) as { at: number }).at, at - (at % 3_600_000), '留最新的');
});

test('子程序結束的那一段不算 CPU；系統的時鐘被校正不影響；次數不會倒扣；一小時一行', linux, (t) => {
  let at = Date.parse('2026-03-02T10:00:00+08:00');
  let ticks = 0;
  const file = join(tempDir(t), 'diary.ndjson');
  const diary = createDiary(file, () => at, () => ticks);
  const look = (processes: ProcessSample[], crashes = 0) => { ticks += 60_000; at += 60_000; diary.look({ pid: 5, processes, answerMs: 1, crashes }); };
  look([proc(5, 50, 1000), proc(6, 50, 50_000)], 2);
  look([proc(5, 50, 2000)], 0);
  look([proc(5, 50, 8000)]);
  at += 30 * 60_000;
  look([proc(5, 50, 14_000)]);
  at -= 20 * 60_000;
  look([proc(5, 50, 20_000)]);
  assert.match(diary.summary().join('\n'), /^2026-03-02（一）（到現在）：.*CPU 平均 10\.0%、最忙的一小時 10\.0%.*自己結束 2 次、容器開過 1 次$/);
  diary.close(0);
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 2, '同一個小時只有一行');
});

test('10 分鐘存一次；自己結束過、管家要結束時馬上存；存不進去照樣跑', linux, (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'diary.ndjson');
  let ticks = 0;
  const now = () => Date.parse('2026-03-02T10:00:00+08:00');
  const diary = createDiary(file, now, () => ticks);
  const read = () => fs.readFileSync(file, 'utf8');
  const look = (minutes: number, crashes = 0) => { ticks += minutes * 60_000; diary.look({ pid: 5, processes: [proc(5, 50, 0)], answerMs: 1, crashes }); };
  const first = read();
  look(9);
  assert.equal(read(), first, '還沒到 10 分鐘');
  look(1);
  const second = read();
  assert.notEqual(second, first);
  look(9);
  assert.equal(read(), second, '存過之後再等 10 分鐘');
  look(0, 1);
  assert.equal(JSON.parse(read()).crashes, 1);
  look(1, 1);
  diary.close(1);
  assert.equal(JSON.parse(read()).samples, 5);
  diary.close(2);
  assert.equal(JSON.parse(read()).crashes, 2);

  const full = createDiary(join(dir, '沒有這個資料夾', 'diary.ndjson'), now);
  full.idle(1);
  assert.match(full.summary()[0]!, /自己結束 1 次/);
});

test('每隔一陣子看一次；過了午夜把到前一天為止的印一次；伺服器停了、換了的那一次不算', linux, async (t) => {
  let at = Date.parse('2026-03-02T23:59:00+08:00');
  const now = () => at;
  const diary = createDiary(join(tempDir(t), 'diary.ndjson'), now);
  const server = { state: 'running' as ServerState, pid: 7 as number | undefined, crashes: 0 };
  const said: string[] = [];
  let asked = 0;
  let duringAsk = () => {};
  const keeper = keepDiary({ holidays: async () => (day) => day === '2026-03-02', diary, server, now, log: (text) => { said.push(text); }, everyMs: 5, barTimes: async () => undefined, answers: async () => { asked++; duringAsk(); return true; }, sampler: { sample: async (root) => ({ list: [proc(root, 100, 0)] }), close() {} } });
  t.after(() => { keeper.stop(); });
  assert.ok(await until(() => asked >= 3));
  assert.deepEqual(said, []);
  at += 2 * 60_000;
  assert.ok(await until(() => said.length > 0));
  assert.match(said[0]!, /^摘要 2026-03-02（一，休市）：.*記憶體平均 100/);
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
  let counted = 0;
  const diary = { look: ({ answerMs, crashes }: { answerMs: number | undefined; crashes: number }) => { seen.push(answerMs); counted = crashes; }, idle: () => { idle++; }, bars() {}, clear() {}, close: (crashes: number) => { closed = crashes; }, summary: () => { throw new Error('壞的紀錄'); } };
  let closed: number | undefined;
  let at = Date.parse('2026-03-02T23:59:00+08:00');
  const server = { state: 'running' as ServerState, pid: 7 as number | undefined, crashes: 0 };
  let list: ProcessSample[] | undefined = [proc(7, 1, 0)];
  let broken = false;
  let answers = async () => true;
  let asked = 0;
  const keeper = keepDiary({ holidays: async () => (day) => day === '2026-03-02', diary, server, now: () => at, log() {}, everyMs: 5, barTimes: async () => undefined, answers: () => { asked++; return answers(); }, sampler: { async sample() { if (broken) throw new Error('讀不到'); return list && { list }; }, close() {} } });
  t.after(() => { keeper.stop(); });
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
  // 回答花多久是毫秒；自己結束的次數照伺服器說的。
  server.crashes = 4;
  answers = async () => { await new Promise((resolve) => { setTimeout(resolve, 30); }); return true; };
  assert.ok(await until(() => seen.at(-1) !== undefined));
  assert.ok(seen.at(-1)! > 25 && seen.at(-1)! < 5000, String(seen.at(-1)));
  assert.equal(counted, 4);

  // 過了午夜、摘要算不出來：管家照跑。
  at += 2 * 60_000;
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
  keeper.stop();
  await pause();
  const ended = asked;
  await pause();
  assert.equal(asked, ended);
  assert.equal(closed, 4);
});

test('K 線多快：每一段的上限，95% 落在哪一段；沒有是 undefined，太久是無限大', () => {
  const times = createBarTimes();
  assert.equal(within95(times.counts()), undefined);
  for (let i = 0; i < 95; i++) times.add(i % 2 ? 100 : 80.5);
  for (let i = 0; i < 5; i++) times.add(400);
  assert.equal(within95(times.counts()), 100, '剛好 95 筆');
  times.add(5000);
  assert.equal(within95(times.counts()), 500);
  assert.ok(BAR_TIME_EDGES.includes(150), '驗收的那條線');
  assert.deepEqual([times.counts()[BAR_TIME_EDGES.indexOf(100)], times.counts().at(-1)], [95, 1]);
  const slow = createBarTimes();
  slow.add(2001);
  assert.equal(within95(slow.counts()), Infinity);
});

test('K 線多快算進每天：同一個伺服器只加多出來的，換一個從頭算；重開接著用', linux, (t) => {
  const file = join(tempDir(t), 'diary.ndjson');
  const now = () => Date.parse('2026-03-02T10:00:00+08:00');
  const diary = createDiary(file, now);
  const counts = (...ms: number[]) => { const times = createBarTimes(); for (const one of ms) times.add(one); return times.counts(); };
  diary.look({ pid: 5, processes: [proc(5, 50, 0)], answerMs: 1, crashes: 0 });
  assert.match(diary.summary()[0]!, /；K 線多快沒有問到；/);
  diary.bars(5, counts());
  assert.match(diary.summary()[0]!, /；沒有人打開 K 線；/);
  diary.bars(5, counts(30));
  diary.bars(5, counts(30, 90));
  diary.bars(9, counts(30, 90));
  assert.match(diary.summary()[0]!, /；打開 K 線 4 筆，95% 在 100 毫秒內準備好；自己結束/);
  diary.bars(9, counts(9999));
  diary.close(0);
  const row = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  for (const bad of [{ crashes: '1' }, { bars: undefined }, { bars: [1] }, { bars: (row.bars as number[]).map(() => 'x') }]) fs.appendFileSync(file, `${JSON.stringify({ ...row, ...bad })}\n`);
  assert.match(createDiary(file, now).summary()[0]!, /；打開 K 線 5 筆，95% 在 2000 毫秒以上準備好；/);
});

test('每看 10 次問一次 K 線多快，要看摘要時馬上問；伺服器沒在跑、問到一半換了、沒回答都不算', linux, async (t) => {
  const got: [number, readonly number[]][] = [];
  const diary = { look() {}, idle() {}, clear() {}, close() {}, bars: (pid: number, counts: readonly number[]) => { got.push([pid, counts]); }, summary: () => [] };
  const server = { state: 'running' as ServerState, pid: 7 as number | undefined, crashes: 0 };
  let looks = 0;
  let asked = 0;
  let at = 0;
  let answer = async (): Promise<number[] | undefined> => [1];
  const keeper = keepDiary({ holidays: async () => (day) => day === '2026-03-02', diary, server, log() {}, everyMs: 2, answers: async () => { looks++; return true; }, barTimes: () => { asked++; at ||= looks; return answer(); }, sampler: { sample: async () => ({ list: [proc(7, 1, 0)] }), close() {} } });
  t.after(() => { keeper.stop(); });
  assert.ok(await until(() => asked > 0));
  assert.equal(at, 10);
  keeper.stop();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  got.length = 0;
  await keeper.refresh();
  assert.deepEqual(got, [[7, [1]]]);
  answer = async () => undefined;
  await keeper.refresh();
  answer = async () => { server.pid = 8; return [1]; };
  await keeper.refresh();
  const before = asked;
  server.state = 'off';
  await keeper.refresh();
  assert.equal(asked, before);
  assert.equal(got.length, 1);
});

test('問伺服器 K 線多快：它一直不答就放棄，連線有關掉', linux, async (t) => {
  const dir = tempDir(t);
  let asked = 0;
  const channel = createAdminChannel({ dataDir: dir, platform: currentPlatform(), commands: { 'bar-times': () => { asked++; return new Promise(() => {}); } } });
  await channel.listen();
  t.after(() => channel.close());
  const pipes = () => process.getActiveResourcesInfo().filter((name) => name === 'PipeWrap').length;
  const before = pipes();
  assert.equal(await Promise.race([askBarTimes(dir, 50), new Promise((resolve) => { setTimeout(resolve, 5000, '卡住').unref(); })]), undefined);
  assert.equal(asked, 1);
  assert.ok(await until(() => pipes() === before));
});

test('平日的休市日照台股的休市表；週末不標', () => {
  const holiday = twHolidays();
  assert.deepEqual(['2026-12-24', '2026-12-25', '2026-10-10', '2027-01-01', '2027-01-02', '2027-01-04'].map(holiday), [false, true, false, true, false, false]);
});
