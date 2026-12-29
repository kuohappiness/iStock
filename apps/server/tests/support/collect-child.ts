// AC-2-9 的子程序：在給的資料夾裡跑一次收集，跑到第 N 個請求就把自己硬殺掉（和斷電一樣：來不及收尾、檔案寫到一半）。
// 用法：node collect-child.ts <資料夾> <第幾個請求> <再等幾毫秒>。印出假 shioaji 的 pid，測試最後把它們關掉。
import { collectKit } from './collect-kit.ts';

const [, , dataDir, nth, delay] = process.argv;
const s = await collectKit({ after() {} }, {}, dataDir);
s.onSpawn = (child) => { process.stdout.write(`${child.pid}\n`); };
s.fake.accounts = s.fake.accounts.filter((a) => a.account_type === 'S');
// 假的保管處只在記憶體裡：真的會留著的那兩筆（帳戶的對照、是哪一份資料庫），先放回去。
await s.vault.set('sinopac-accounting.account-s1', '9X9Z|7654321');
await s.rememberDatabase();
if (!(await s.status()).on) await s.on();
let count = 0;
s.fake.override = () => {
  if (++count === Number(nth)) setTimeout(() => process.kill(process.pid, 'SIGKILL'), Number(delay));
  return undefined;
};
await s.tick();
process.stdout.write('done\n');
process.exit(0);
