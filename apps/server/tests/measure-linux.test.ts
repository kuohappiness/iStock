// Linux 的記憶體取樣改讀 statm（docs/tasks/linux-host.md 2.2）：每一版核心都有，頁大小不寫死。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentPlatform } from '../src/platform/index.ts';
import { linuxSampler } from '../src/platform/linux/measure.ts';
import { tempDir } from './harness.ts';

const only = { skip: currentPlatform().name === 'linux' ? false : '只在 Linux 跑' };

/** 假的 /proc：一個程序，和伺服器自己的 auxv。 */
function fakeProc(t: TestContext, statm: string | undefined, auxv: Buffer | undefined): string {
  const dir = tempDir(t);
  mkdirSync(join(dir, '7'));
  mkdirSync(join(dir, 'self'));
  writeFileSync(join(dir, '7', 'stat'), `7 (a ) b) S 1 ${'0 '.repeat(9)}20 30 0 0\n`);
  if (statm !== undefined) writeFileSync(join(dir, '7', 'statm'), statm);
  if (auxv) writeFileSync(join(dir, 'self', 'auxv'), auxv);
  return dir;
}
const auxvOf = (...words: number[]) => Buffer.from(BigUint64Array.from(words.map(BigInt)).buffer);

test('私人的記憶體是（常駐 − 共用）× 頁大小：4K、16K、64K；讀不到或算出負的寫 0，程序沒了就不算', only, async (t) => {
  const sample = (statm: string | undefined, auxv: Buffer | undefined) => linuxSampler(fakeProc(t, statm, auxv)).sample(7);
  for (const page of [4096, 16384, 65536]) {
    assert.deepEqual(await sample('9000 1000 400 10 0 700 0\n', auxvOf(16, 6, 6, page, 0, 0)), { list: [{ pid: 7, privateBytes: 600 * page, cpuMs: 500 }] });
  }
  const zero = { list: [{ pid: 7, privateBytes: 0, cpuMs: 500 }] };
  assert.deepEqual(await sample('9000 400 1000 10 0 700 0\n', auxvOf(6, 4096, 0, 0)), zero, '負的');
  assert.deepEqual(await sample('看不懂\n', auxvOf(6, 4096, 0, 0)), zero, 'statm 看不懂');
  assert.deepEqual(await sample('9000 1000 400 10 0 700 0\n', undefined), zero, '沒有 auxv');
  assert.deepEqual(await sample('9000 1000 400 10 0 700 0\n', auxvOf(16, 6, 0, 0)), zero, 'auxv 裡沒有頁大小');
  assert.deepEqual(await sample('9000 1000 400 10 0 700 0\n', Buffer.alloc(5)), zero, 'auxv 不完整');
  assert.equal(await sample(undefined, auxvOf(6, 4096, 0, 0)), undefined, 'statm 不在（程序剛結束）');
});

test('真的 /proc：和核心自己算的 RssAnon 差不多', only, async (t) => {
  const anon = /RssAnon:\s+(\d+) kB/.exec(readFileSync('/proc/self/status', 'utf8'))?.[1];
  if (!anon) { t.skip('這個核心沒有 RssAnon'); return; }
  const got = (await linuxSampler().sample(process.pid))?.list.find((p) => p.pid === process.pid);
  const ratio = got!.privateBytes / (Number(anon) * 1024);
  assert.ok(ratio > 0.5 && ratio < 2, `比例 ${ratio}`);
});
