// 把面板與終端機能做的事接到開關、更新、裝置與檔案上（docs/tasks/linux-host.md 3.3）。和 main.ts 分開放，接線才測得到。
import type { Server } from 'node:http';
import { join } from 'node:path';
import { readSupportEnds, saveSupportEnds, supportEndsSoon } from '../host-facts.ts';
import { closeKeysByUser, readKeyGate } from '../key-gate.ts';
import { askServer, pairDevice } from './ask-server.ts';
import type { ControlActions } from './control.ts';
import { ActionError } from './action-error.ts';
import { createHostDevices } from './devices.ts';
import { createHostAccounting } from './host-accounting.ts';
import { createHostData } from './host-data.ts';
import { createInUse } from './in-use.ts';
import type { Launch } from './launch.ts';
import { versionDir } from './layout.ts';
import type { Layout } from './layout.ts';
import { panelActions } from './panel-actions.ts';
import type { PanelActions } from './panel-actions.ts';
import { createPanelKeys } from './panel-keys.ts';
import { listenPanel } from './panel-server.ts';
import { NOT_SERVING, PANEL_PORT, privateHost } from './serve-host.ts';
import { sharedFiles } from './shared-files.ts';
import type { Switch } from './switch.ts';
import type { Updater } from './updater.ts';

export interface WiringOptions {
  layout: Layout;
  power: Switch;
  updater: Updater;
  marketOpen(): Promise<boolean>;
  /** 每天的摘要。 */
  summary(): Promise<string[]>;
  /** 只有管家自己知道的：裝好了沒（含還原好了沒）、有什麼問題、資料和行情來源對不上的原因（trial-data.ts）、要用哪一版。 */
  state(): { ready: boolean; usable: boolean; problem: string | undefined; mismatch?: string | undefined; launch: Launch | undefined };
  /** 行情從哪來：模擬行情時和另一台同時開也沒關係。 */
  source: 'sim' | 'sinopac';
  log(text: string): void;
}

export interface Wiring {
  control: ControlActions;
  panel: PanelActions;
  /** 開給控制面板的連線。開不起來不影響伺服器，終端機的指令照用：只記下來。 */
  openPanel(): Promise<Server | undefined>;
}

export function wire({ layout, power, updater, marketOpen, summary, state, source, log }: WiringOptions): Wiring {
  const { data, serveStatus } = layout;
  const userData = createHostData({
    dataDir: data, file: join(layout.app, 'newest-data.json'), power, log,
    refusal: () => (state().mismatch ? new ActionError('wrong-data', state().mismatch!) : !state().usable ? new ActionError('not-now', '還在安裝或還原，好了再試') : inUse.now ? new ActionError('in-use', '另一台說它在用：先把那一邊停掉') : undefined),
  });
  const inUse = createInUse({ power, log, heard: userData.heard });
  const accounting = createHostAccounting({ dataDir: data, keyDir: layout.keys, cli: join(versionDir(layout), 'apps/server/src/admin-cli.ts'), power, usable: () => state().usable });
  const keys = createPanelKeys({ file: join(layout.app, 'panels.json'), log });
  const ask = <T>(work: Parameters<typeof askServer<T>>[1]) => askServer(data, work);
  const status = () => {
    const { ready, problem, launch } = state();
    const supportEnds = readSupportEnds(data);
    return {
      version: layout.version, source, ready, want: power.want, server: power.server.state, since: power.server.since ?? null, crashes: power.server.crashes,
      hold: power.hold ?? null, updating: updater.doing ?? null, lastUpdate: updater.last ?? null, problem: problem ?? null,
      unproven: launch?.unproven ?? false, failed: launch?.failed ?? null, failedWhy: launch?.failedWhy ?? null, inUse: inUse.now,
      supportEnds: supportEnds ?? null, supportEndsSoon: supportEnds !== undefined && supportEndsSoon(supportEnds, Date.now()),
      ...userData.state(), accounting: accounting.state(), keyGate: readKeyGate(data),
    };
  };
  const panel = panelActions({
    status, power, inUse, updater, marketOpen, keys, ask,
    devices: createHostDevices({ dataDir: data, stopped: () => power.server.pid === undefined, ask }),
    pairDevice: () => pairDevice(data, serveStatus),
    files: sharedFiles(data), userData, accounting, setSupportEnds: (day) => { saveSupportEnds(data, day); }, closeKeys: () => closeKeysByUser(data),
  });
  return {
    panel,
    control: {
      status,
      start: async () => { await power.start(); return { ready: state().usable }; },
      stop: async () => { await power.stop(); return {}; },
      standby: async () => { await power.standby(); return {}; },
      summary,
      'use-this-data': () => userData.keep(),
      update: () => updater.update(false),
      'update-anytime': () => updater.update(true),
      'pair-panel': () => {
        const host = privateHost(serveStatus, PANEL_PORT);
        if (!host) throw new Error(NOT_SERVING);
        return { address: `https://${host}:${PANEL_PORT}`, code: keys.newCode() };
      },
      panels: () => keys.list(),
      'revoke-panel': (id) => keys.revoke(id),
    },
    openPanel: () => listenPanel({ socketDir: layout.sockets, serveStatusDir: serveStatus, keys, log, actions: panel })
      .catch((error: unknown) => { log(`給控制面板的連線開不起來：${error instanceof Error ? error.message : '不明的錯誤'}`); return undefined; }),
  };
}
