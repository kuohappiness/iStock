// 控制面板能做的事，全部列在這裡（docs/tasks/linux-host.md 3.3）：名稱、收哪些內容、怎麼做。沒有列的一律拒絕，沒有執行指令、沒有路徑。
import { isDay } from '../host-facts.ts';
import { ActionError } from './action-error.ts';
import type { Ask } from './ask-server.ts';
import type { HostDevices } from './devices.ts';
import type { InUse } from './in-use.ts';
import type { PanelKeys } from './panel-keys.ts';
import type { sharedFiles } from './shared-files.ts';
import type { Switch } from './switch.ts';
import type { Updater } from './updater.ts';

/** 結果是一個檔：開好的檔與要送的長度。 */
export class SendFile {
  readonly fd: number;
  readonly size: number;
  constructor(fd: number, size: number) {
    this.fd = fd;
    this.size = size;
  }
}

export interface PanelAction {
  /** 寫在記錄裡的名稱。 */
  title: string;
  /** 收的內容，一個都不能少、不能多。 */
  args?: Record<string, (value: unknown) => boolean>;
  /** 只是看，或面板自己一直做的：做好了不記，沒做成才記。 */
  quiet?: true;
  run(args: Record<string, unknown>): unknown;
}
export type PanelActions = Readonly<Record<string, PanelAction>>;

/** 准存的名稱：看盤與帳務的券商金鑰、K 棒資料模組上傳用的。別的（例如推播的私鑰）伺服器自己產生，不讓面板換。 */
export const SECRET_NAMES: readonly string[] = ['sinopac.api-key', 'sinopac.secret-key', 'sinopac-accounting.api-key', 'sinopac-accounting.secret-key', 'github.kbars-token']; // leak-ok: 保管處裡的名稱，不是金鑰

const isText = (value: unknown): value is string => typeof value === 'string';
const isFlag = (value: unknown) => typeof value === 'boolean';
const isId = (value: unknown) => isText(value) && /^[0-9a-f]{1,64}$/.test(value);

export interface PanelActionOptions {
  status(): Record<string, unknown>;
  power: Pick<Switch, 'start' | 'stop' | 'standby'>;
  inUse: InUse;
  updater: Pick<Updater, 'refusal' | 'update'>;
  marketOpen(): Promise<boolean>;
  devices: HostDevices;
  /** 產生裝置的配對碼。 */
  pairDevice(): Promise<{ host: string; code: string }>;
  ask: <T>(work: (ask: Ask) => Promise<T>) => Promise<T>;
  /** 現在為什麼不收這把金鑰；收的話是 undefined。 */
  secretRefusal(name: string): string | undefined;
  files: ReturnType<typeof sharedFiles>;
  setSupportEnds(day: string | null): void;
  keys: Pick<PanelKeys, 'list' | 'revoke'>;
}

export function panelActions({ status, power, inUse, updater, marketOpen, devices, pairDevice, ask, secretRefusal, files, setSupportEnds, keys }: PanelActionOptions): PanelActions {
  return {
    status: { title: '狀態', quiet: true, run: () => status() },
    start: { title: '開始', run: async () => { inUse.check(); await power.start(); } },
    // 停乾淨了才回答，最久約 1 分半。
    stop: { title: '停止', run: () => power.stop() },
    standby: { title: '待命', run: () => power.standby() },
    'in-use': { title: '另一台在用', args: { using: isFlag }, quiet: true, run: ({ using }) => inUse.say(using as boolean) },
    // 只回答「開始做了」：下載與打包要好幾分鐘，做到哪、成不成功看狀態的 updating、lastUpdate。
    update: { title: '更新', args: { anytime: isFlag }, run: async ({ anytime }) => {
      const refusal = updater.refusal();
      if (refusal) throw new ActionError('not-now', refusal);
      if (!anytime && await marketOpen()) throw new ActionError('market-open', '現在是盤中，換版時行情會斷一兩分鐘');
      updater.update(anytime as boolean).catch(() => { /* 記在 lastUpdate */ });
    } },

    'pair-device': { title: '產生裝置的配對碼', run: () => pairDevice() },
    devices: { title: '列出裝置', quiet: true, run: () => devices.list() },
    'revoke-device': { title: '撤銷裝置', args: { id: isId }, run: ({ id }) => devices.revoke(id as string) },

    // 只寫不讀：沒有任何動作拿得回值。
    'set-secret': { title: '存金鑰', args: { name: (name) => isText(name) && SECRET_NAMES.includes(name), value: isText }, run: async ({ name, value }) => {
      const refusal = secretRefusal(name as string);
      if (refusal) throw new ActionError('no-keys', refusal);
      await ask((call) => call('set-secret', { name, value }));
    } },

    logs: { title: '列出 log', quiet: true, run: () => files.logs() },
    log: { title: '拿 log', args: { name: isText }, run: ({ name }) => files.log(name as string) },
    kbars: { title: 'K 棒的清單', run: () => files.manifest() },
    kbar: { title: '拿 K 棒的檔', args: { name: isText }, run: ({ name }) => files.kbar(name as string) },

    'support-ends': { title: '記下主機哪一天停止安全更新', args: { day: (day) => day === null || isDay(day) }, run: ({ day }) => { setSupportEnds(day as string | null); } },
    panels: { title: '列出面板', quiet: true, run: () => keys.list() },
    'revoke-panel': { title: '撤銷面板', args: { id: isId }, run: ({ id }) => { if (!keys.revoke(id as string)) throw new ActionError('no-panel', '沒有這個面板，或已經撤銷了'); } },
  };
}
