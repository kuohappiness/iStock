// 控制面板連過主機之後的每一種畫面（tools/panel-host/ui.mjs 算出來的樣子），給 tests/panel-ui.test.mjs 對字、
// tests/panel-window.test.mjs 在 Windows 上真的畫出來。名稱、日期、數字都是編的。
import { createUi } from '../tools/panel-host/ui.mjs';

/** 編的「現在」：這台電腦時區的 2026-12-28 16:20。 */
export const NOW = new Date(2026, 11, 28, 16, 20).getTime();
const at = (month, day, hour, minute) => new Date(2026, month - 1, day, hour, minute).getTime();
const NEW = 'b'.repeat(40);

export const HOST = {
  version: NEW, source: 'sinopac', ready: true, want: 'on', server: 'running', hold: null, updating: null, lastUpdate: null, problem: null, unproven: false,
  failed: null, failedWhy: null, inUse: false, supportEnds: '2031-06-30', supportEndsSoon: false, generation: 3, newest: 3, keyGate: { kind: 'closed' },
};
export const STATE = {
  paired: true, host: HOST, error: null, seenAt: NOW, trial: false, pc: 'off', holder: 'host', doing: null, step: null, interrupted: null,
  backup: { at: at(12, 28, 8, 12), late: false }, revoking: { host: 0, pc: 0 },
  kbars: { dir: 'D:\\kbars', at: at(12, 27, 15, 40), copied: 3, bytes: 44_000_000, doing: null }, logsAt: null, versions: 'same',
};
/** 主機在待命、用的是這台電腦。 */
const ON_PC = { pc: 'running', holder: 'pc', host: { ...HOST, want: 'standby', server: 'off', inUse: true } };
const AWAY = { host: null, error: { code: 'unreachable', text: '連不到主機' }, seenAt: at(12, 28, 9, 42) };
const info = (more) => ({ generation: 3, format: 1, exportedAt: null, changedAt: at(12, 28, 8, 12), groups: 5, instruments: 43, notes: 12, alerts: 7, drawings: 18, settings: 4, closedDays: 0, ...more });
const [PHONE, PAD, OLD] = ['a', 'b', 'c'].map((letter) => letter.repeat(18));
const device = (id, label, name, lastSeen) => ({ id, label, name, paired: '12/11 21:13', pairedMs: 0, lastSeen });
export const LISTS = {
  host: { known: true, fresh: true, revoking: 0, revoked: 1, devices: [device(PHONE, 'iPhone 主畫面 App', '工作用手機', '剛剛'), device(PAD, 'iPad Safari', '客廳平板', '3 小時前')] },
  pc: { known: true, fresh: false, revoking: 0, revoked: 0, devices: [device(OLD, 'iPhone 主畫面 App', '工作用手機', '12/20 08:40')] },
};

/** 假的 helper：change 蓋過 STATE，answers 是每個動作的回答（可以是函式）。asked 記下叫過什麼。 */
export function fakeUi(change = {}, answers = {}, more = {}) {
  let state = { ...STATE, ...change };
  const asked = [];
  const events = [];
  let ack;
  const ui = createUi({
    state: () => state, now: () => NOW, dayOf: (version) => (version === NEW && state.versions !== 'pc-old' ? '12-29' : undefined),
    changed: (event) => { if (event) events.push(event); }, ack: { get: () => ack, set: (id) => { ack = id; } },
    run: async (name, args) => {
      asked.push(args && Object.keys(args).length ? [name, args] : [name]);
      const answer = answers[name];
      return (await (typeof answer === 'function' ? answer(args) : answer)) ?? { ok: true, result: name === 'devices' ? LISTS : {} };
    },
    ...more,
  });
  return { ui, asked, events, set: (next) => { state = { ...state, ...next }; }, view: () => ui.view(`這台電腦 ${state.versions === 'pc-old' ? '12-24' : '12-29'} 版`), press: (act, args) => ui.press(act, args) };
}

const no = (code, error, more) => ({ ok: false, code, error, ...more });
/** [檔名, 哪一頁, 樣子, 回答, 按了什麼]。 */
const LIST = [
  ['01-主機開著', 'host', {}],
  ['02-這台電腦當備援', 'pc', {}],
  ['03-換到這台電腦前先說', 'pc', {}, {}, ['take-over']],
  ['04-正在換回主機', 'host', { ...ON_PC, doing: 'hand-back', step: 'put' }],
  ['05-換到這台電腦用', 'pc', ON_PC, { 'take-over': { ok: true, result: { generation: 4 } } }, ['take-over-now']],
  ['06-用電腦時的主機', 'host', ON_PC],
  ['07-主機待命電腦比較新', 'host', { holder: 'pc', host: { ...HOST, want: 'standby', server: 'off' } }],
  ['08-兩邊都改過選一份', 'host', ON_PC, { 'hand-back': no('both-changed', '兩邊都改過', { compare: { host: info({ changedAt: at(12, 28, 22, 40) - 86_400_000, instruments: 41 }), pc: info({ changedAt: at(12, 27, 21, 14), drawings: 15 }) } }) }, ['hand-back']],
  ['09-連不到主機', 'host', AWAY],
  ['10-連不到時的這台電腦', 'pc', AWAY],
  ['11-用備份接手', 'pc', AWAY, { 'take-over': no('unreachable', '連不到主機', { backup: { at: at(12, 28, 8, 12), from: 'host', info: info() } }) }, ['take-over']],
  ['12-更新中', 'host', { host: { ...HOST, updating: '安裝 abc1234' } }],
  ['13-盤中按更新', 'host', {}, { update: no('market-open', '現在是盤中') }, ['update']],
  ['14-更新好了提醒電腦也更新', 'host', { versions: 'pc-old' }],
  ['15-更新沒成功', 'host', { host: { ...HOST, failed: 'abc1234', failedWhy: '新版開起來之後太久沒有回應' } }],
  ['16-更多', 'host', {}, {}, ['open', { page: 'more', side: 'host' }]],
  ['17-第一次連接主機', 'pc', { paired: false }, {}, ['open', { page: 'connect' }]],
  ['18-金鑰還不能放', 'host', {}, {}, ['open', { page: 'keys' }]],
  ['19-金鑰准許驗一次', 'host', { host: { ...HOST, keyGate: { kind: 'trial', until: NOW + 52 * 60_000 } } }, {}, ['open', { page: 'keys' }]],
  ['20-金鑰驗過了', 'host', { host: { ...HOST, keyGate: { kind: 'open' } } }, {}, ['open', { page: 'keys' }]],
  ['21-下單鎖沒開自己關上', 'host', { host: { ...HOST, keyGate: { kind: 'closed', unlocked: true } } }, {}, ['open', { page: 'keys' }]],
  ['22-撤銷裝置問另一邊', 'host', {}, {}, ['open', { page: 'devices-revoke', side: 'host', id: PHONE }]],
  ['23-主機快沒有安全更新', 'host', { host: { ...HOST, supportEnds: '2027-04-30', supportEndsSoon: true } }],
  ['24-主機還在試跑', 'host', { trial: true, host: { ...HOST, source: 'sim' } }],
  ['25-做到一半被關掉', 'host', { interrupted: 'take-over', host: { ...HOST, want: 'standby', server: 'off' } }],
  ['26-這台電腦連過的更多', 'pc', {}, {}, ['open', { page: 'more', side: 'pc' }]],
  ['28-主機關著', 'host', { host: { ...HOST, want: 'off', server: 'off' } }],
  ['29-這台電腦開著', 'pc', ON_PC],
];

/** 給 istock-panel.ps1 -Scene 的內容。 */
export async function scenes() {
  const made = [];
  for (const [name, side, change, answers, press] of LIST) {
    const { view, press: go } = fakeUi(change, answers);
    const answer = press && await go(...press);
    made.push({ name, side, view: view(), page: answer?.page ?? null });
  }
  const { view } = fakeUi();
  const devices = { ...LISTS.host, header: '配對過的裝置' };
  made.push({ name: '27-主機的裝置與配對', side: 'host', view: view(), page: null, list: true, pair: true, answers: { devices, pair: { code: 'K7MP4QRW', seconds: 287, issued: 1, address: 'https://istock.example.ts.net' } } }); // leak-ok: 編的網址
  return made;
}
