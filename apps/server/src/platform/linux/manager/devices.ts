// 配對過的裝置（docs/tasks/linux-host.md 3.3）。伺服器開著就問它；沒開著時直接看資料庫，也直接在裡面撤銷：
// 手機弄丟時不用等伺服器開起來，下次開的時候那一台就已經不能用了。
import { ActionError } from './action-error.ts';
import type { OfflineDevicesError } from '../../../storage/offline-devices.ts';
import type { Ask } from './ask-server.ts';

export interface HostDevice { id: string; label: string; createdAt: number; lastSeenAt: number | null; revoked: boolean }

export interface HostDevices {
  list(): Promise<HostDevice[]>;
  revoke(id: string): Promise<void>;
}

const NONE = '沒有這台裝置，或已經撤銷了';

export function createHostDevices({ dataDir, stopped, ask }: { dataDir: string; stopped(): boolean; ask: <T>(work: (ask: Ask) => Promise<T>) => Promise<T> }): HostDevices {
  /** 伺服器停著時做 work；開著的話是 undefined。work 不等別的東西，做的時候伺服器不會開起來。直接看不了的交給 instead。 */
  async function offline<T>(work: (store: import('../../../storage/userdata-db.ts').UserdataStore) => T, instead: (error: OfflineDevicesError) => T | Promise<T>): Promise<{ value: T } | undefined> {
    // 用到才載入：第一次安裝時外部套件還沒裝好。
    const { OfflineDevicesError: Offline, withStoredDevices } = await import('../../../storage/offline-devices.ts');
    if (!stopped()) return undefined;
    try { return { value: withStoredDevices(dataDir, work) }; } catch (error) {
      if (!(error instanceof Offline)) throw error;
      return { value: await instead(error) };
    }
  }
  const openFirst = (error: OfflineDevicesError): never => { throw new ActionError('server-off', error.message); };
  return {
    async list() {
      const rows = await offline((store) => store.listDevices().map((d) => ({ id: d.id, label: d.label, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt ?? null, revoked: d.revokedAt !== undefined })), openFirst);
      return rows ? rows.value : ask((call) => call('devices') as Promise<HostDevice[]>);
    },
    async revoke(id) {
      // 還沒有資料就沒有裝置。剛換成新版、還沒開過的先升級再撤銷：叫使用者先開伺服器的話，弄丟的手機會有幾秒連得上。
      const done = await offline((store) => store.revokeDevice(id, Date.now() * 1000), async (error) => {
        if (error.kind === 'none') return false;
        const { revokeStored } = await import('../../../storage/offline-devices.ts');
        try { await revokeStored(dataDir, [id], Date.now()); } catch { return openFirst(error); }
        return true;
      });
      if (done) { if (!done.value) throw new ActionError('no-device', NONE); return; }
      await ask(async (call) => {
        // 伺服器的錯誤沒有代碼；面板要分得出「早就撤銷了」和「沒做成」。
        if (!(await call('devices') as HostDevice[]).some((one) => one.id === id && !one.revoked)) throw new ActionError('no-device', NONE);
        await call('revoke', { id });
      });
    },
  };
}
