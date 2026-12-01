// 平台的介面（docs/tasks/skeleton.md〈共同規則〉「只有某個作業系統才有的程式集中在一處」）。
// 實作在 platform/windows/（第一階段的 Windows 服務）與 platform/linux/（雲端開發與 CI）；之後的「Linux 部署」要明確的設定才打開，現在不寫。
// 其他程式只引用這裡的介面，pnpm check 擋住 platform/ 以外直接判斷作業系統（tools/boundary.mjs 的 checkPlatform）。

export interface Platform {
  readonly name: 'windows' | 'linux';
  /**
   * 沒用設定改時的資料夾（docs/tasks/skeleton.md 3a 第 6 點）：Windows 是 %LOCALAPPDATA%\iStock，
   * Linux 是 $XDG_DATA_HOME/istock（沒設或不是完整路徑時用 ~/.local/share/istock）。找不到時丟出錯誤，訊息不帶路徑。
   */
  defaultDataDir(env: Readonly<Record<string, string | undefined>>, home: string): string;
  /** 比對兩個路徑是不是同一個用的寫法：Windows 的檔案系統不分大小寫，Linux 分。 */
  pathKey(path: string): string;
}
