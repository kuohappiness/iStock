// 使用者資料包存在這台電腦的備份（docs/tasks/linux-host.md 3.4〈備份〉）：主機壞掉時用它接手。
// 檔名帶第幾代、什麼時候存的（這台電腦的時鐘）、從哪一台拿的：host-g<世代>-<時間>.sqlite、pc-g….sqlite。留 14 份，新舊先看世代再看時間：
// 比較舊的那一代就算比較晚做，也不會擠掉比較新的。
// 使用者選了不留的那一份叫 left-…：另外留 14 份，接手時不會自己拿來用。
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readPackage } from '../../apps/server/src/storage/user-package.ts';

export const KEEP = 14;
const NAME = /^(left-)?(host|pc)-g(\d{1,10})-(\d{13})\.sqlite$/;

export function createBackups(folder, now = Date.now) {
  // 上次做到一半的。
  try { for (const name of readdirSync(folder)) if (/^part-\d+\.sqlite$/.test(name)) rmSync(join(folder, name), { force: true }); } catch { /* 還沒有資料夾 */ }
  let parts = 0;
  const list = (aside = false) => {
    let names = [];
    // 整個資料夾被刪掉：當成沒有備份。
    try { names = readdirSync(folder); } catch { /* 下次存的時候再建 */ }
    return names.flatMap((name) => {
      const found = NAME.exec(name);
      return found && (found[1] !== undefined) === aside ? [{ from: found[2], generation: Number(found[3]), at: Number(found[4]), file: join(folder, name) }] : [];
      // 時間在未來的是時鐘曾經跑掉時存的：排在同一代的最後，不當成最新的。
    }).sort((a, b) => b.generation - a.generation || Number(a.at > now()) - Number(b.at > now()) || b.at - a.at);
  };
  return {
    list,
    /** 還沒確定的檔放這裡：keep 之後才算備份。 */
    part() { mkdirSync(folder, { recursive: true }); return join(folder, `part-${++parts}.sqlite`); },
    /** 看得懂才留，回這一份的內容；看不懂丟 UserDataError。aside：使用者選了不留的那一份。 */
    keep(part, from, aside = false) {
      let info;
      try { info = readPackage(part); } catch (error) { rmSync(part, { force: true }); throw error; }
      let at = now();
      const named = () => join(folder, `${aside ? 'left-' : ''}${from}-g${info.generation}-${at}.sqlite`);
      // 不蓋掉已經有的。
      while (existsSync(named())) at++;
      const file = named();
      renameSync(part, file);
      for (const old of list(aside).slice(KEEP)) if (old.file !== file) rmSync(old.file, { force: true });
      return { file, at, info };
    },
    drop: (part) => { rmSync(part, { force: true }); },
    /** 最新、讀得懂的那一份；沒有是 undefined。 */
    latest() {
      for (const one of list()) try { return { ...one, info: readPackage(one.file) }; } catch { /* 壞了：看下一份 */ }
      return undefined;
    },
  };
}
