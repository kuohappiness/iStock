// 子程序的輸出：處理一行時暫停讀，慢的接收端不會讓整份輸出堆在伺服器的記憶體裡（審查第 4 條）；被訊號結束算 crashed。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runHelper } from '../src/index.ts';
import { helperEnv, SYSTEM_PYTHON, tempDir } from './support/fake.ts';

test('接收端慢時子程序那邊等：伺服器這邊一次只留著幾行，輸出總共 60 MB 也不會堆起來', async (t) => {
  const dir = tempDir(t);
  const script = join(dir, 'flood.py');
  // 300 行、每行約 200 KB；寫滿管線時 Python 的 write 會等。
  writeFileSync(script, [
    'import json, sys',
    'pad = "x" * 200000',
    'for i in range(300):',
    '    sys.stdout.write(json.dumps({"type": "bars", "i": i, "pad": pad}) + "\\n")',
    'sys.stdout.write(json.dumps({"type": "done"}) + "\\n")',
    'sys.stdout.flush()',
  ].join('\n'));
  let seen = 0;
  let peak = 0;
  const base = process.memoryUsage().heapUsed + process.memoryUsage().external;
  const outcome = await runHelper({
    python: SYSTEM_PYTHON, script, env: helperEnv(join(dir, 'home'), {}), input: {}, timeoutMs: 60_000,
    onMessage: async (m) => {
      if (m.type === 'bars') {
        assert.equal(m.i, seen);
        seen++;
        await new Promise((r) => setTimeout(r, 3));
        const used = process.memoryUsage().heapUsed + process.memoryUsage().external - base;
        if (used > peak) peak = used;
      }
    },
  });
  assert.equal(outcome.kind, 'done');
  assert.equal(seen, 300);
  // 沒有回壓時會堆到 60 MB 以上；有回壓時只有管線與幾塊還沒處理的。
  assert.ok(peak < 30 * 1024 * 1024, `最多多用了 ${Math.round(peak / 1024 / 1024)} MB`);
});

test('onMessage 回 stop 就不再交下一行；被訊號結束算 crashed', async (t) => {
  const dir = tempDir(t);
  const many = join(dir, 'many.py');
  writeFileSync(many, 'import sys\nfor i in range(1000):\n    sys.stdout.write(\'{"type":"x"}\\n\')\nsys.stdout.flush()\nimport time\ntime.sleep(30)\n');
  let calls = 0;
  const stopped = await runHelper({
    python: SYSTEM_PYTHON, script: many, env: helperEnv(join(dir, 'home'), {}), input: {}, timeoutMs: 20_000,
    onMessage: () => { calls++; return calls === 3 ? 'stop' : undefined; },
  });
  assert.equal(calls, 3);
  assert.equal(stopped.kind, 'crashed');
  const killed = join(dir, 'killed.py');
  writeFileSync(killed, 'import os, signal, sys\nif sys.platform == "win32":\n    os._exit(9)\nos.kill(os.getpid(), signal.SIGKILL)\n');
  assert.equal((await runHelper({ python: SYSTEM_PYTHON, script: killed, env: helperEnv(join(dir, 'home'), {}), input: {}, timeoutMs: 20_000, onMessage: () => undefined })).kind, 'crashed');
});
