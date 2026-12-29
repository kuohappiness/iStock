// 伺服器停著時直接看、直接撤銷配對過的裝置：手機弄丟時不用先開伺服器，下次開的時候那一台就已經不能用了。
// Linux 主機的管家（platform/linux/manager/devices.ts）用 withStoredDevices，電腦的控制面板（tools/panel-host/elevated.mjs）用 revokeStored。
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { readFormat } from './format.ts';
import { present, USERDATA_FILE } from './generation.ts';
import { lockDir } from './lock.ts';
import { openUserdata, USERDATA_FORMAT, userdataStore } from './userdata-db.ts';
import type { UserdataStore } from './userdata-db.ts';

/** 直接看不了：還沒有資料（none），或剛換成新版、還沒開過，資料的格式要先升級（format）。 */
export class OfflineDevicesError extends Error {
  readonly kind: 'none' | 'format';
  constructor(kind: 'none' | 'format') {
    super(kind === 'none' ? '還沒有配對過裝置：先開伺服器' : '資料的格式和這一版不一樣：先開伺服器');
    this.kind = kind;
  }
}

/** 在 dataDir 的資料庫做 work。呼叫的人先確定伺服器停著，做完之前不會開起來。 */
export function withStoredDevices<T>(dataDir: string, work: (store: UserdataStore) => T): T {
  const path = join(dataDir, USERDATA_FILE);
  if (!present(path)) throw new OfflineDevicesError('none');
  const db = new DatabaseSync(path);
  try {
    if (readFormat(db) !== USERDATA_FORMAT) throw new OfflineDevicesError('format');
    return work(userdataStore(db));
  } finally { db.close(); }
}

/** 要開伺服器之前先撤銷這幾台（已經撤銷的、不在的不算錯）。格式比較舊就先升級；伺服器開著時丟錯誤。 */
export async function revokeStored(dataDir: string, ids: readonly string[], nowMs: number): Promise<void> {
  if (!ids.length || !present(join(dataDir, USERDATA_FILE))) return;
  const lock = lockDir(dataDir);
  try {
    const { db } = await openUserdata(join(dataDir, USERDATA_FILE), { now: () => nowMs * 1000 });
    try { for (const id of ids) userdataStore(db).revokeDevice(id, nowMs * 1000); } finally { db.close(); }
  } finally { lock.release(); }
}
