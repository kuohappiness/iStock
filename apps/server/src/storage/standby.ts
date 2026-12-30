// 這一台是主機的備援（docs/tasks/linux-host.md 3.5）：平常與接手期間都不匯出、不同步、不上傳 K 棒，不會用舊的蓋掉主機傳上去的。
// 記在 setting 表，跟著機器走，不進使用者資料包。電腦的控制面板在換過去、換過來的時候記（tools/panel-host/elevated.mjs），主機自己不記；
// 沒連接過主機的人沒有這一列，照舊。之後改回只用這台電腦：istock-admin kbars-standby off。
import { join } from 'node:path';
import { present, USERDATA_FILE } from './generation.ts';
import { lockDir } from './lock.ts';
import { openUserdata } from './userdata-db.ts';

export const STANDBY_SETTING = 'kbars.standby';

/** 伺服器停著時記下來，回原本是不是就記過了。還沒有資料的電腦沒有東西要記；伺服器開著時丟錯誤。 */
export async function markStandby(dataDir: string, nowMs: number): Promise<boolean> {
  if (!present(join(dataDir, USERDATA_FILE))) return false;
  const lock = lockDir(dataDir);
  try {
    const { db } = await openUserdata(join(dataDir, USERDATA_FILE), { now: () => nowMs * 1000 });
    try {
      const before = db.prepare('SELECT value FROM setting WHERE key = ?').get(STANDBY_SETTING) !== undefined;
      if (!before) db.prepare('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)').run(STANDBY_SETTING, 'on', nowMs * 1000);
      return before;
    } finally { db.close(); }
  } finally { lock.release(); }
}
