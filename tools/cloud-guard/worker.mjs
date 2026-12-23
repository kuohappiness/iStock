// 檢查的那一半：run.mjs 開的子程序，從標準輸入讀一次指令，跑規則，把結果寫回去。當掉、逾時、寫不出結果，run.mjs 都當成擋下。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readManifest } from './paths.mjs';

const input = JSON.parse(readFileSync(0, 'utf8'));
// 實測用：故意當掉或卡住，看會不會擋（只會讓檢查失敗，不會放行）。
if (process.env.ISTOCK_GUARD_FAULT === 'crash') process.abort();
if (process.env.ISTOCK_GUARD_FAULT === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
const { findProblems } = await import('./rules.mjs');
const problems = [];
let stdin;
if (input.stdin !== undefined) {
  try { stdin = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(input.stdin, 'base64')); } catch { problems.push('標準輸入的內容不是 UTF-8，沒辦法做外流檢查：存成 UTF-8 再送'); }
}
problems.push(...findProblems({ tool: input.tool, argv: input.argv, cwd: process.cwd(), stdin, manifest: readManifest(input.home), app: join(input.home, 'app') }));
process.stdout.write(JSON.stringify({ nonce: input.nonce, problems }));
