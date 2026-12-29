// 帳務的檔放在伺服器資料夾的哪裡：收集的程式（collector.ts）與 Linux 主機換版前的備份（platform/linux/manager/backup.ts）共用。
export const ACCOUNTING_FOLDER = 'accounting';
export const DATABASE_FILE = 'accounting.sqlite';
/** 開關、失敗次數與代稱；真的帳號不在這裡。 */
export const SETTINGS_FILE = 'state.json';
/** 上次把備份交出去的時間（毫秒）。在主機上由另一個程序寫，所以不放設定檔。 */
export const BACKED_UP_FILE = 'backed-up';
/** 傳到一半的檔放這裡（都是加密的），傳完就刪。 */
export const TRANSFER_FOLDER = 'accounting-transfer';
/** 兩台之間傳的加密檔最多多大：超過就不收，也不讀進記憶體。 */
export const SEALED_MAX = 200 * 1024 * 1024;
