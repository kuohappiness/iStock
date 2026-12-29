// AC-E-3 的子程序：打開加密的檔，一筆一筆加、一筆存一次；第 N 次存到某一步時把自己硬殺掉（和斷電一樣，來不及收尾）。
// 用法：node sealed-child.ts <檔> <鑰匙 hex> <第幾次存> <哪一步> <共幾筆>。每存好一次印一行「第幾筆」。從硬碟上有幾筆接著加。
import { openAccounting, recordFetch } from '../../src/index.ts';

const [, , path, hex, nth, step, total] = process.argv;
let saves = 0;
const { db, save } = await openAccounting(path!, { now: Date.now, key: Buffer.from(hex!, 'hex'), onStep: (s) => { if (s === step && saves === Number(nth)) process.kill(process.pid, 'SIGKILL'); } });
const count = () => Number(db.prepare('SELECT COUNT(*) AS n FROM fetch').get()!.n);
for (let n = count(); n < Number(total); n++) {
  // 時間照第幾筆給：接著跑的和一次跑完的內容一樣（編號不一樣）。
  recordFetch(db, { source: 'sinopac', query: 'balance', account: 'acct-1', accountType: 'securities', purpose: 'daily', tradingDay: `2026-03-0${n + 2}`, clientVersion: '1.8.1', fetchedAt: Date.parse('2026-03-02T20:30:00+08:00') * 1000 + n * 86_400_000_000, rows: [{ n, pad: 'x'.repeat(2000) }] }, [{ real: 'FAKE-ACCT-0001', alias: 'acct-1' }]);
  saves++;
  save();
  process.stdout.write(`${n + 1}\n`);
}
db.close();
