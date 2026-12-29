// 配對過的裝置（docs/tasks/linux-host.md 3.3）。伺服器開著就問它；沒開著時直接看資料庫，也直接在裡面撤銷：
// 手機弄丟時不用等伺服器開起來，下次開的時候那一台就已經不能用了。
import { ActionError } from './action-error.ts';
import type { Ask } from './ask-server.ts';

export interface HostDevice { id: string; label: string; createdAt: number; lastSeenAt: number | null; revoked: boolean }

export interface HostDevices {
  list(): Promise<HostDevice[]>;
  revoke(id: string): Promise<void>;
}

const NONE = '沒有這台裝置，或已經撤銷了';

export function createHostDevices({ dataDir, stopped, ask }: { dataDir: string; stopped(): boolean; ask: <T>(work: (ask: Ask) => Promise<T>) => Promise<T> }): HostDevices {
  /** 伺服器停著時做 work；開著的話是 undefined。work 不等別的東西，做的時候伺服器不會開起來。 */
  async function offline<T>(work: (store: import('../../../storage/userdata-db.ts').UserdataStore) => T): Promise<{ value: T } | undefined> {
    // 用到才載入：第一次安裝時外部套件還沒裝好。
    const { OfflineDevicesError, withStoredDevices } = await import('../../../storage/offline-devices.ts');
    if (!stopped()) return undefined;
    try { return { value: withStoredDevices(dataDir, work) }; } catch (error) {
      throw error instanceof OfflineDevicesError ? new ActionError('server-off', error.message) : error;
    }
  }
  return {
    async list() {
      const rows = await offline((store) => store.listDevices().map((d) => ({ id: d.id, label: d.label, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt ?? null, revoked: d.revokedAt !== undefined })));
      return rows ? rows.value : ask((call) => call('devices') as Promise<HostDevice[]>);
    },
    async revoke(id) {
      const done = await offline((store) => store.revokeDevice(id, Date.now() * 1000));
      if (done) { if (!done.value) throw new ActionError('no-device', NONE); return; }
      await ask(async (call) => {
        // 伺服器的錯誤沒有代碼；面板要分得出「早就撤銷了」和「沒做成」。
        if (!(await call('devices') as HostDevice[]).some((one) => one.id === id && !one.revoked)) throw new ActionError('no-device', NONE);
        await call('revoke', { id });
      });
    },
  };
}
