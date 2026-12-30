// 控制面板能做的事，全部列在這裡（docs/tasks/linux-host.md 3.3）：名稱、收哪些內容、怎麼做。沒有列的一律拒絕，沒有執行指令、沒有路徑。
import type { Readable } from 'node:stream';
import { isGeneration } from '../../../storage/generation.ts';
import type { KeyGateState } from '../../types.ts';
import { isDay } from '../host-facts.ts';
import { ActionError } from './action-error.ts';
import type { Ask } from './ask-server.ts';
import type { HostDevices } from './devices.ts';
import type { HostAccounting } from './host-accounting.ts';
import type { HostData } from './host-data.ts';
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

/** 聽來的世代遠小於存得下的：說錯了也還加得上去，`./istock use-this-data` 救得回來。 */
const isHeard = (value: unknown) => isGeneration(value) && value <= 1_000_000;

export interface PanelAction {
  /** 寫在記錄裡的名稱。 */
  title: string;
  /** 收的內容，一個都不能少、不能多。 */
  args?: Record<string, (value: unknown) => boolean>;
  /** 只是看，或面板自己一直做的：做好了不記，沒做成才記。 */
  quiet?: true;
  /** 內容是一個檔（application/octet-stream），交給 run 的 body 自己讀；沒有 args。allowed 問這個面板還能不能用：收檔要好一陣子。gone 是面板不等了、斷線了。 */
  file?: true;
  run(args: Record<string, unknown>, body: Readable, allowed: () => boolean, gone?: AbortSignal): unknown;
}
export type PanelActions = Readonly<Record<string, PanelAction>>;

/** 准存的名稱：看盤與帳務的券商金鑰、K 棒資料模組上傳用的、美股歷史日 K 用的（Tiingo）。別的（例如推播的私鑰）伺服器自己產生，不讓面板換。 */
export const SECRET_NAMES: readonly string[] = ['sinopac.api-key', 'sinopac.secret-key', 'sinopac-accounting.api-key', 'sinopac-accounting.secret-key', 'github.kbars-token', 'tiingo.api-key']; // leak-ok: 保管處裡的名稱，不是金鑰

const isText = (value: unknown): value is string => typeof value === 'string';
const isFlag = (value: unknown) => typeof value === 'boolean';
/** 32 個位元組的 base64。 */
const isKey = (value: unknown) => isText(value) && /^[A-Za-z0-9+/]{43}=$/.test(value);
/** 帳戶的代稱（accounting/accounts.ts）；會放進子程序的命令列。 */
const isAliases = (value: unknown) => Array.isArray(value) && value.length <= 20 && value.every((one) => isText(one) && /^[a-z]+-[A-Z]\d{1,3}$/.test(one));
const isId = (value: unknown) => isText(value) && /^[0-9a-f]{1,64}$/.test(value);

export interface PanelActionOptions {
  status(): Record<string, unknown>;
  power: Pick<Switch, 'start' | 'stop' | 'standby'>;
  inUse: Pick<InUse, 'say'>;
  updater: Pick<Updater, 'refusal' | 'update'>;
  marketOpen(): Promise<boolean>;
  devices: HostDevices;
  /** 產生裝置的配對碼。 */
  pairDevice(): Promise<{ host: string; code: string }>;
  ask: <T>(work: (ask: Ask) => Promise<T>) => Promise<T>;
  files: ReturnType<typeof sharedFiles>;
  userData: Pick<HostData, 'info' | 'send' | 'take' | 'keep'>;
  accounting: Pick<HostAccounting, 'send' | 'done' | 'take' | 'merge'>;
  setSupportEnds(day: string | null): void;
  /** 關上：不准再用真的券商金鑰。 */
  closeKeys(): KeyGateState;
  keys: Pick<PanelKeys, 'list' | 'revoke'>;
}

export function panelActions({ status, power, inUse, updater, marketOpen, devices, pairDevice, ask, files, userData, accounting, setSupportEnds, closeKeys, keys }: PanelActionOptions): PanelActions {
  return {
    status: { title: '狀態', quiet: true, run: () => status() },
    start: { title: '開始', run: () => power.start() },
    // 停乾淨了才回答，最久約 1 分半。
    stop: { title: '停止', run: () => power.stop() },
    standby: { title: '待命', run: () => power.standby() },
    'in-use': { title: '另一台在用', args: { using: isFlag, generation: isHeard }, quiet: true, run: ({ using, generation }) => inUse.say(using as boolean, generation as number) },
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

    // 只寫不讀：沒有任何動作拿得回值。收不收由伺服器決定（../key-gate.ts），這裡只照轉；准許收金鑰只能在主機的終端機，不能加進來。
    'set-secret': { title: '存金鑰', args: { name: (name) => isText(name) && SECRET_NAMES.includes(name), value: isText }, run: async ({ name, value }) => { await ask((call) => call('set-secret', { name, value })); } },

    // 只能關，和 ./istock keys close 一樣；正在跑的來源幾秒內停。
    'keys-close': { title: '關上，不准用真的券商金鑰', run: () => closeKeys() },

    // 使用者資料包（storage/user-package.ts）。放進來與改用這一台的，伺服器都要停著。
    'user-data': { title: '看使用者的資料', quiet: true, run: () => userData.info() },
    export: { title: '拿使用者資料包', run: () => userData.send() },
    import: { title: '放進使用者資料包', file: true, run: (_, body, allowed) => userData.take(body, false, allowed) },
    'import-discard': { title: '放進使用者資料包，放棄蓋掉的改動', file: true, run: (_, body, allowed) => userData.take(body, true, allowed) },
    'use-this-data': { title: '用這一台的資料，放棄另一台比較新的改動', run: () => userData.keep() },

    // 帳務檔（host-accounting.ts）：都是用電腦的備份鑰匙加密的，鑰匙每次帶來、用完就丟。合併時伺服器要停著；先送檔再叫合併，要問是不是同一個帳戶時不用重送。
    'accounting-backup': { title: '拿帳務的備份', args: { key: isKey }, run: ({ key }, _body, _allowed, gone) => accounting.send(key as string, gone) },
    'accounting-backup-done': { title: '帳務的備份電腦核對過了', run: () => accounting.done() },
    'accounting-put': { title: '收帳務的檔', file: true, run: (_, body) => accounting.take(body) },
    'accounting-merge': { title: '把收到的帳務合併進來', args: { key: isKey, same: isAliases }, run: ({ key, same }, _, allowed, gone) => accounting.merge(key as string, same as string[], allowed, gone) },

    logs: { title: '列出 log', quiet: true, run: () => files.logs() },
    log: { title: '拿 log', args: { name: isText }, run: ({ name }) => files.log(name as string) },
    kbars: { title: 'K 棒的清單', run: () => files.manifest() },
    kbar: { title: '拿 K 棒的檔', args: { name: isText }, run: ({ name }) => files.kbar(name as string) },

    'support-ends': { title: '記下主機哪一天停止安全更新', args: { day: (day) => day === null || isDay(day) }, run: ({ day }) => { setSupportEnds(day as string | null); } },
    panels: { title: '列出面板', quiet: true, run: () => keys.list() },
    'revoke-panel': { title: '撤銷面板', args: { id: isId }, run: ({ id }) => { if (!keys.revoke(id as string)) throw new ActionError('no-panel', '沒有這個面板，或已經撤銷了'); } },
  };
}
