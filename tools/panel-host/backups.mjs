// 使用者資料包存在這台電腦的備份（docs/tasks/linux-host.md 3.4〈備份〉）：主機壞掉時用它接手。
// 檔名帶第幾代、什麼時候做的、從哪一台拿的：host-g<世代>-<時間>.sqlite、pc-g….sqlite。留 14 份，新舊先看世代再看時間：
// 比較舊的那一代就算比較晚做，也不會擠掉比較新的。
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readPackage } from '../../apps/server/src/storage/user-package.ts';

export const KEEP = 14;
const NAME = /^(host|pc)-g(\d{1,10})-(\d{13})\.sqlite$/;

export function createBackups(folder) {
  mkdirSync(folder, { recursive: true });
  // 上次做到一半的。
  for (const name of readdirSync(folder)) if (/^part-\d+\.sqlite$/.test(name)) rmSync(join(folder, name), { force: true });
  let parts = 0;
  const list = () => readdirSync(folder).flatMap((name) => {
    const found = NAME.exec(name);
    return found ? [{ from: found[1], generation: Number(found[2]), at: Number(found[3]), file: join(folder, name) }] : [];
  }).sort((a, b) => b.generation - a.generation || b.at - a.at);
  return {
    list,
    /** 還沒確定的檔放這裡：keep 之後才算備份。 */
    part: () => join(folder, `part-${++parts}.sqlite`),
    /** 看得懂才留，回這一份的內容；看不懂丟 UserDataError。 */
    keep(part, from) {
      let info;
      try { info = readPackage(part); } catch (error) { rmSync(part, { force: true }); throw error; }
      const file = join(folder, `${from}-g${info.generation}-${info.exportedAt}.sqlite`);
      if (existsSync(file)) rmSync(part); else renameSync(part, file);
      for (const old of list().slice(KEEP)) if (old.file !== file) rmSync(old.file, { force: true });
      return { file, info };
    },
    drop: (part) => { rmSync(part, { force: true }); },
    /** 最新、讀得懂的那一份；沒有是 undefined。 */
    latest() {
      for (const one of list()) try { return { ...one, info: readPackage(one.file) }; } catch { /* 壞了：看下一份 */ }
      return undefined;
    },
  };
}
