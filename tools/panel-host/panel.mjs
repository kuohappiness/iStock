// 控制面板連過主機之後的整個後半：helper.mjs 做事、ui.mjs 決定畫什麼，這裡把兩個接起來，再補上版本的日期與配對手機的那一頁。
// 面板只叫得到這幾個：look、press（按了一個鈕）、devices、pair；自己送的是 { event: 'view', view } 與 { event: 'page', page: null, side }。
import { createHelper } from './helper.mjs';
import { createUi } from './ui.mjs';

/** 主機給的配對碼有效多久（apps/server/src/net/pairing.ts）。 */
const PAIR_SECONDS = 300;

export function createPanel({ store, capture, repo, emit, now = Date.now, ...rest }) {
  let ui;
  /** 問過的版本：這台電腦沒有的不要每 10 秒問一次。 */
  const asking = new Set();
  const days = new Map();
  /** 某一版是哪一天的；這台電腦還沒有那一版時是 undefined。 */
  const dayOf = (version) => days.get(version);
  const readDay = async (version) => {
    const { code, stdout } = await capture('git', ['-C', repo, 'show', '-s', '--format=%cs', version], { timeoutMs: 10_000 });
    const day = /^\d{4}-(\d{2}-\d{2})$/m.exec(stdout)?.[1];
    if (code === 0 && day) days.set(version, day); else days.delete(version);
  };
  const say = (event) => { emit(event ?? { event: 'view', view: ui.view(days.has('HEAD') ? `這台電腦 ${days.get('HEAD')} 版` : '') }); };
  const helper = createHelper({ store, capture, repo, now, ...rest, emit: () => {
    const version = helper?.state().host?.version;
    if (/^[0-9a-f]{40}$/.test(version ?? '') && !days.has(version) && !asking.has(version)) { asking.add(version); void readDay(version).then(() => { say(); }); }
    if (ui) say();
  } });
  ui = createUi({
    state: helper.state, run: helper.run, dayOf, now,
    changed: (page) => { if (page) emit({ event: 'page', ...page }); say(); },
    ack: { get: () => store.data.ack, set: (id) => { store.note({ ack: id }); } },
  });

  /** 主機的時鐘和這台電腦的不一定一樣：新配好的那台用「剛才的清單裡沒有」來認，不比時間。 */
  let before;
  const devices = async () => {
    const answer = await helper.run('devices');
    if (!answer.ok) return answer;
    const { host } = answer.result;
    return { ...answer, result: { ...answer.result, host: { ...host, devices: host.devices.map((one) => ({ ...one, pairedMs: before && !before.has(one.id) ? 1 : 0 })) } } };
  };
  const pair = async () => {
    const list = await helper.run('devices');
    if (list.ok && list.result.host.fresh) before = new Set(list.result.host.devices.map((one) => one.id));
    const answer = await helper.run('pair-device');
    return answer.ok ? { ok: true, result: { code: answer.result.code, seconds: PAIR_SECONDS, issued: 1, address: `https://${answer.result.host}` } } : answer;
  };

  const commands = {
    look: async () => { asking.clear(); await readDay('HEAD'); await helper.run('look'); say(); return { ok: true, result: null }; },
    press: async ({ act, args }) => ({ ok: true, result: await ui.press(act, args) }),
    devices, pair,
  };
  return {
    load: async () => { await helper.load(); await readDay('HEAD'); say(); },
    tick: helper.tick,
    view: () => ui.view(),
    /** 不丟例外：作業系統的錯誤只說代碼，文字裡可能有路徑。 */
    async run(name, args) {
      if (!Object.hasOwn(commands, name)) return { ok: false, code: 'no-action', error: '不認得的動作：控制面板關掉再打開' };
      try { return await commands[name](args && typeof args === 'object' ? args : {}); } catch (error) { return { ok: false, code: 'failed', error: `沒有做成（${error?.code ?? error?.name ?? '不明'}）` }; }
    },
  };
}
