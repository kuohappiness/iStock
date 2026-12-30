// 兩邊都收集過帳務的測試台（panel-office.ts 加 books-kit.ts）：給 panel-books.test.ts、panel-books-rough.test.ts。
import type { TestContext } from 'node:test';
import fs from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../harness.ts';
import { group } from '../manager-harness.ts';
import { collected, daysIn, KEY, KEY_TEXT, pc } from './books-kit.ts';
import type { Books } from './books-kit.ts';
import { collectKit } from './collect-kit.ts';
import { office } from './panel-office.ts';
import type { Office } from './panel-office.ts';

export const D28 = '2026-12-28';
export const D29 = '2026-12-29';

/** 主機上現在有哪幾天：照面板那樣拿一份出來看。 */
export async function onHost(t: TestContext, o: Office): Promise<string[]> {
  const got = await o.wiring.panel['accounting-backup']!.run({ key: KEY_TEXT }, undefined as never, () => true) as { fd: number };
  const file = join(tempDir(t), 'host');
  try { fs.writeFileSync(file, fs.readFileSync(got.fd)); } finally { fs.closeSync(got.fd); }
  return daysIn(file);
}
export const onPc = (s: Books) => s.query("SELECT DISTINCT trading_day FROM fetch WHERE query = 'balance' AND status = 'ok' ORDER BY 1");
/** 放進主機（主機停著）。 */
export async function putOnHost(t: TestContext, o: Office, from: Books) {
  const file = join(tempDir(t), 'put');
  await pc(from).backup(file, KEY);
  await o.wiring.panel['accounting-put']!.run({}, fs.createReadStream(file), () => true);
  return o.wiring.panel['accounting-merge']!.run({ key: KEY_TEXT, same: ['sinopac-S1'] }, undefined as never, () => true);
}
/** 電腦用過一陣子、收集過這幾天，主機是空的：第一次搬之前的樣子。 */
export async function first(t: TestContext, days: string[], more: { booksMs?: number } = {}) {
  const books = await collected(await collectKit(t), ...days);
  const o = await office(t, { books, ...more });
  await group(o.laptop, '電腦');
  o.pc.state = 'running';
  await o.helper.tick();
  return { o, books };
}
