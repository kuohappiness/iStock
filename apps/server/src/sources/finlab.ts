// FinLab 的多年日 K 與除權息接進伺服器（docs/tasks/finlab-adapter.md 3.5、F2、F4）。
// 管理指令：
// - finlab-status：上次跑的時間、結果的種類、檔數、K 棒數、事件數、各種「對不上」的次數、核對差太多的檔數、版本；不印憑證與股票代號。
// - finlab-sync：現在就跑一次（--full 從頭補齊）。
// - finlab-check-worst：上次從頭補齊時還原核對差最多的 20 檔與它們的事件（找核對差的原因用；印股票代號，只給使用者自己看）。
// - finlab-login-start／finlab-login-wait：使用者那邊的 istock-admin finlab-login 用。start 回 FinLab 的登入網址（一次性，只送到使用者
//   自己的視窗、不寫進 log），wait 等登入結束；成功時三樣憑證已經存進保管處，回的只有結果的種類。
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFinlabHistory, ensureRuntime, finlabPlatform, HELPER_SCRIPT, LOCK_FILE } from '@istock/adapter-finlab';
import type { FinlabHistory, FinlabHistoryOptions } from '@istock/adapter-finlab';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';

export interface FinlabServerOptions {
  /** 測試：換掉 Python 執行環境、子程序的額外環境變數、計時。 */
  overrides?: Partial<Pick<FinlabHistoryOptions, 'ensureRuntime' | 'extraEnv' | 'spawn' | 'runAtMinute' | 'checkEveryMs' | 'syncTimeoutMs' | 'loginTimeoutMs' | 'setTimer' | 'clearTimer' | 'systemNow'>>;
  /** 自動排程（測試不開，用 finlab-sync 手動跑）。 */
  autoStart?: boolean;
}

export function finlabCommands(host: CommandHost, options: FinlabServerOptions = {}): { history: FinlabHistory; commands: Record<string, AdminCommand> } {
  const root = join(host.dataDir, 'finlab');
  const platform = finlabPlatform();
  const history = createFinlabHistory({
    root,
    script: fileURLToPath(HELPER_SCRIPT),
    platform,
    sink: host.storage,
    secret: (name) => host.vault().get(name),
    setSecret: (name, value) => host.vault().set(name, value),
    instruments: () => host.core.instrumentList(),
    log: host.log,
    systemNow: () => Date.now() * 1000,
    ensureRuntime: (signal) => ensureRuntime({ root, lockFile: fileURLToPath(LOCK_FILE), platform, signal }),
    ...options.overrides,
  });
  if (options.autoStart !== false) history.start();
  host.onStop(() => history.stop());

  const commands: Record<string, AdminCommand> = {
    'finlab-status': () => history.status(),
    'finlab-sync': async (args) => history.sync(args.full === true),
    'finlab-login-start': async () => {
      try {
        return await history.loginStart();
      } catch (error) {
        throw new AdminError(error instanceof Error ? error.message : '登入沒開始');
      }
    },
    'finlab-login-wait': async () => history.loginWait(),
    'finlab-check-worst': async () => history.checkWorst(),
  };
  return { history, commands };
}
