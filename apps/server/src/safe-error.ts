// 別的程式丟出來的錯誤（檔案系統、SQLite、載入套件）訊息常帶本機路徑，Windows 的路徑裡有使用者名稱：只印錯誤代碼（S7）。
// 不引用任何套件：main.ts 在載入其他程式之前就要用它。
const CODE = /^[\w.-]{1,40}$/;
/** 套件名稱（@scope/name 或 name），不是路徑。 */
const PACKAGE = /^(?:@[a-z0-9][\w.-]{0,60}\/)?[a-z0-9][\w.-]{0,60}$/i;

/** 錯誤代碼；沒有代碼時只說是哪一種錯誤。訊息一律不印。 */
export function safeErrorDetail(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && CODE.test(code)) return `錯誤代碼 ${code}`;
  return `${error instanceof Error ? error.name : '不明的錯誤'}（訊息可能帶本機路徑，不印）`;
}

/**
 * 載入程式失敗時給人看的一句：錯誤代碼；找不到套件時加上套件的名稱與怎麼修（名稱照 Node 的訊息取，是路徑就不印）。
 */
export function loadFailureDetail(error: unknown): string {
  const detail = safeErrorDetail(error);
  const code = (error as { code?: unknown } | null)?.code;
  if (code !== 'ERR_MODULE_NOT_FOUND') return detail;
  const name = /^Cannot find package '([^']+)'/.exec(error instanceof Error ? error.message : '')?.[1];
  const which = name && PACKAGE.test(name) ? `找不到套件 ${name}` : '找不到要載入的程式';
  return `${detail}（${which}：在 repo 的資料夾跑 pnpm install --frozen-lockfile）`;
}
