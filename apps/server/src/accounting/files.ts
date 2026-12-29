// 帳務的檔放在伺服器資料夾的哪裡：收集的程式（collector.ts）與 Linux 主機換版前的備份（platform/linux/manager/backup.ts）共用。
export const ACCOUNTING_FOLDER = 'accounting';
export const DATABASE_FILE = 'accounting.sqlite';
/** 開關、失敗次數與代稱；真的帳號不在這裡。 */
export const SETTINGS_FILE = 'state.json';
