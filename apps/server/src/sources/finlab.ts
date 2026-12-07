// FinLab 的帳號接進伺服器（docs/tasks/finlab-adapter.md 3.3）：只剩登入，給之後的 FinLab 模組群用。
// 2026-12-07 起 FinLab 不再補日 K 與除權息（歷史日 K 改由交易所的資料與 K 棒資料模組提供）；資料庫裡已經寫進去的 FinLab 資料不刪。
// 管理指令：
// - finlab-status：有沒有憑證、正在不在登入、版本；不印憑證。
// - finlab-login-start／finlab-login-wait：使用者那邊的 istock-admin finlab-login 用。start 回 FinLab 的登入網址（一次性，只送到使用者
//   自己的視窗、不寫進 log），wait 等登入結束；成功時三樣憑證已經存進保管處，回的只有結果的種類。
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFinlabAccount, ensureRuntime, finlabPlatform, HELPER_SCRIPT, LOCK_FILE } from '@istock/adapter-finlab';
import type { FinlabAccount, FinlabAccountOptions } from '@istock/adapter-finlab';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';

export interface FinlabServerOptions {
  /** 測試：換掉 Python 執行環境、子程序的額外環境變數、計時。 */
  overrides?: Partial<Pick<FinlabAccountOptions, 'ensureRuntime' | 'extraEnv' | 'spawn' | 'loginTimeoutMs' | 'systemNow'>>;
}

export function finlabCommands(host: CommandHost, options: FinlabServerOptions = {}): { account: FinlabAccount; commands: Record<string, AdminCommand> } {
  const root = join(host.dataDir, 'finlab');
  const platform = finlabPlatform();
  const account = createFinlabAccount({
    root,
    script: fileURLToPath(HELPER_SCRIPT),
    platform,
    secret: (name) => host.vault().get(name),
    setSecret: (name, value) => host.vault().set(name, value),
    log: host.log,
    systemNow: () => Date.now() * 1000,
    ensureRuntime: (signal) => ensureRuntime({ root, lockFile: fileURLToPath(LOCK_FILE), platform, signal }),
    ...options.overrides,
  });
  account.start();
  host.onStop(() => account.stop());

  const commands: Record<string, AdminCommand> = {
    'finlab-status': () => account.status(),
    'finlab-login-start': async () => {
      try {
        return await account.loginStart();
      } catch (error) {
        throw new AdminError(error instanceof Error ? error.message : '登入沒開始');
      }
    },
    'finlab-login-wait': async () => account.loginWait(),
  };
  return { account, commands };
}
