// 用系統管理員身分做的那一步（local.mjs 的 elevate 開的）：看、做、放使用者資料包，停著時撤銷裝置，開關服務。
// 參數是一個 base64url 的 JSON：{ do, service, dataDir, out, file, left, newest, discard, revoke }。結果寫進 out（{ ok, … }），畫面上什麼都不印。
//   info  看這台電腦的資料（有 file 的話連資料包一起看）
//   take  放 file 進來、開伺服器；沒放成時兩邊各有什麼一起回（keep 也回這台電腦的：出錯時可能已經放好了）。有 left 時先把這台電腦原本的存成 left，存不下就不放
//   keep  用這台電腦自己的（比 newest 新一代）、開伺服器
//   give  停伺服器、做一個資料包存成 file
//   start 開伺服器
// take、keep、give 之前都把服務改成手動啟動：電腦重開時自己開起來的話，會和主機同時登入券商。
// take、keep、give 都記下「這台電腦是主機的備援」：之後 K 棒由主機匯出與上傳（storage/standby.ts）；回的 standby 是之前就記過了。
// 開之前都先撤銷 revoke 裡的裝置：弄丟的手機不能趁剛開的那幾秒連上。
import { spawnSync } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { currentPlatform } from '../../apps/server/src/platform/index.ts';
import { powershellExe } from '../../apps/server/src/platform/windows/system.ts';
import { checkAdminDataDir } from '../../apps/server/src/storage/data-dir.ts';
import { revokeStored } from '../../apps/server/src/storage/offline-devices.ts';
import { markStandby } from '../../apps/server/src/storage/standby.ts';
import { exportPackage, importPackage, keepOwnUserData, ownUserData, readPackage, UserDataError } from '../../apps/server/src/storage/user-package.ts';
import { SERVICE_NAME } from '../windows-service.mjs';

const no = (code, error) => ({ ok: false, code, error });

/** 等服務真的到了那個狀態才算；service 先檢查過。 */
function control(action, service) {
  if (action === 'Manual') return powershell(`try { Set-Service -Name ${service} -StartupType Manual -ErrorAction Stop } catch { exit 2 }; if ((Get-Service -Name ${service}).StartType -ne 'Manual') { exit 1 }`);
  const want = action === 'Stop' ? 'Stopped' : 'Running';
  return powershell(`try { ${action}-Service -Name ${service} -ErrorAction Stop } catch { exit 2 }; if ((Get-Service -Name ${service}).Status -ne '${want}') { exit 1 }`);
}
const powershell = (command) => spawnSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', command], { stdio: 'ignore', windowsHide: true }).status === 0;

/** 做一件。測試換掉 power（開關服務）與 now。 */
export async function perform(job, { power = control, now = Date.now(), platform = currentPlatform() } = {}) {
  if (!SERVICE_NAME.test(job.service)) return no('failed', '服務名稱不對');
  const checked = checkAdminDataDir(job.dataDir, platform);
  if (!checked.ok) return no('failed', '找不到這台電腦上伺服器的資料夾');
  const dataDir = checked.dir;
  const both = () => ({ pc: ownUserData(dataDir) ?? null, ...(job.file ? { package: readPackage(job.file) } : {}) });
  /** 沒撤銷成就不開。 */
  const start = async () => {
    try { await revokeStored(dataDir, job.revoke ?? [], now); } catch { return { revoked: false, started: false }; }
    return { revoked: true, started: power('Start', job.service) };
  };
  try {
    if (['take', 'keep', 'give'].includes(job.do) && !power('Manual', job.service)) return no('not-manual', '這台電腦的服務改不成手動啟動，先不換：不改的話，電腦重開時會和主機同時登入券商');
    switch (job.do) {
      case 'info': return { ok: true, result: both() };
      case 'take': {
        let generation;
        const left = job.left !== undefined && ownUserData(dataDir) !== undefined;
        if (left) await exportPackage(dataDir, job.left, now);
        try { generation = await importPackage({ dataDir, file: job.file, newest: job.newest, discard: job.discard === true, now }); } catch (error) {
          if (error instanceof UserDataError && ['both-changed', 'old-generation'].includes(error.code)) return { ...no(error.code, error.message), ...both() };
          throw error;
        }
        const standby = await markStandby(dataDir, now);
        return { ok: true, result: { generation, left, standby, ...await start() } };
      }
      case 'keep': {
        const generation = await keepOwnUserData(dataDir, job.newest, now);
        const standby = await markStandby(dataDir, now);
        return { ok: true, result: { generation, standby, ...await start() } };
      }
      case 'give': {
        if (!power('Stop', job.service)) return no('not-stopped', '這台電腦的伺服器停不下來');
        const info = await exportPackage(dataDir, job.file, now);
        return { ok: true, result: { ...info, standby: await markStandby(dataDir, now) } };
      }
      case 'start': return { ok: true, result: await start() };
      default: return no('failed', '不認得的動作');
    }
  } catch (error) {
    // 作業系統與 SQLite 的錯誤只說代碼：文字裡有路徑。
    const answer = error instanceof UserDataError ? no(error.code, error.message) : no('failed', `沒有做成（${error?.code ?? error?.name ?? '不明'}）`);
    if (job.do === 'take' || job.do === 'keep') try { answer.pc = ownUserData(dataDir) ?? null; } catch { /* 讀不到就不說 */ }
    return answer;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const job = JSON.parse(Buffer.from(process.argv[2] ?? '', 'base64url').toString('utf8'));
  const answer = await perform(job);
  // 不蓋掉已經有的檔：out 在面板剛開的空資料夾裡。
  writeFileSync(job.out, JSON.stringify(answer), { flag: 'wx' });
  process.exitCode = answer.ok ? 0 : 1;
}
