// 控制面板連主機的那一半（docs/tasks/linux-host.md 3.4）：面板叫得到的動作全在 actions，畫面要的樣子全在 state()。
// - 每 10 秒看一次兩邊。這台電腦的伺服器開著就每 30 秒跟主機說「我在用」；連上時補做：沒撤銷到的裝置、一天一次的備份。
// - 用模擬行情試跑的主機（source 不是 sinopac）：只管它自己，不說在用、不備份、不換來換去。
import { join } from 'node:path';
import { loadNames, namesFile, saveNames, shapeDevices } from '../panel-devices.mjs';
import { createBackups } from './backups.mjs';
import { createBookFiles, createBooks } from './books.mjs';
import { createClient, parseAddress } from './client.mjs';
import { fetchLogs, syncKbars } from './files.mjs';
import { createFlows } from './flows.mjs';
import { hostId } from './store.mjs';

export const TICK_MS = 10_000;
const IN_USE_EVERY_MS = 30_000;
const DAY_MS = 24 * 3_600_000;
/** 備份沒做成，隔多久再試。 */
const RETRY_MS = 3_600_000;
/** 備份多久沒做就提醒。 */
const LATE_MS = 3 * DAY_MS;

const no = (code, error) => ({ ok: false, code, error });
const yes = (result = null) => ({ ok: true, result });
const isIds = (list) => Array.isArray(list) && list.every((id) => /^[0-9a-f]{18}$/.test(id));

/**
 * capture 跑 git（local.mjs）；emit 收 { event, … }；connect 測試才換（自己的 CA）。
 */
export function createHelper({ store, local, folder, repo, capture, emit = () => {}, env = process.env, connect = createClient, now = Date.now, elapsed = () => performance.now(), wait, booksMs }) {
  /** 沒連接過、鑰匙解不開時，每個動作都回同一句。 */
  const offline = (code, error) => { const answer = async () => no(code, error); return { call: answer, upload: answer, download: answer }; };
  let client = offline('no-host', '還沒連接主機');
  let backups;
  let seen = { host: undefined, error: undefined, pc: 'unknown' };
  let step;
  let kbars;
  let versions;
  let beat;

  const say = () => { emit({ event: 'state', state: state() }); };
  // 帳務的備份不分主機：換一台主機時要放得進去。
  const books = createBooks({ store, local, host: () => client, files: createBookFiles(join(folder, 'accounting'), now) });
  const flows = createFlows({
    store, local, books, host: () => client, wait, elapsed, booksMs,
    backups: { part: () => backups.part(), keep: (...args) => backups.keep(...args), drop: (...args) => backups.drop(...args), latest: () => backups?.latest() },
    revokeHost: async () => { await retry('host'); return !store.data.revoke.host.length; },
    revoked: (ids) => { ids.forEach(forget); drop('pc', ids); },
    settled: () => beat, progress: (text) => { step = text; say(); },
  });

  /** 讀設定裡的主機，換上它的連線與備份。 */
  const load = async () => {
    const { host } = store.data;
    seen = { ...seen, host: undefined, error: undefined };
    if (!host) { client = offline('no-host', '還沒連接主機'); backups = undefined; return; }
    // 每一台主機的備份分開：世代各算各的，不能拿來比。
    backups = createBackups(join(folder, `backups-${hostId(host.address).slice(0, 8)}`), now);
    const key = await store.hostKey();
    client = key ? connect({ address: host.address, key }) : offline('key-lost', '解不開存在這台電腦的鑰匙：要重新連接主機');
  };

  const trial = () => store.data.trial;
  const lastBackup = () => backups?.list().filter((one) => one.from === 'host' && one.at <= now()).reduce((last, one) => Math.max(last, one.at), 0) || undefined;

  /** 帳務的那一份：哪一邊都沒有、也沒有備份過是 null，畫面就什麼都不提。 */
  const booksState = () => {
    const { code, pc, todo, confirm } = store.data.books;
    const all = books.files.all();
    // 舊版的主機不說有沒有：當成沒有。
    const onHost = seen.host ? Boolean(seen.host.accounting) : undefined;
    if (!onHost && !pc && !all.length) return null;
    const last = (from) => all.find((one) => one.from === from && !one.held && one.at <= now())?.at ?? null;
    const at = { host: last('host'), pc: last('pc') };
    return {
      code: code !== undefined, host: onHost ?? null, pc, at, copies: all.length, todo: todo ?? null, confirm,
      late: onHost === true && flows.doing !== 'back-up-books' && !trial() && !flows.pcHolds() && now() - (at.host ?? 0) > LATE_MS,
      held: { host: books.files.list('host', true).length, pc: books.files.list('pc', true).length },
      // 主機上刪掉了、或換了一台主機，這台電腦還留著以前的備份。
      orphan: onHost === false && !trial() && !flows.pcHolds() && all.some((one) => one.from === 'host'),
    };
  };

  /** 畫面要的全部。時間都是毫秒。 */
  function state() {
    const { host, revoke, kbars: synced, logsAt, seenAt, moving } = store.data;
    if (!host) return { paired: false, pc: seen.pc };
    const at = lastBackup();
    return {
      paired: true, host: seen.host ?? null, error: seen.error ?? null, seenAt: seenAt ?? null, trial: trial(), pc: seen.pc,
      holder: flows.pcHolds() ? 'pc' : 'host',
      doing: flows.doing ?? null, step: step ?? null, interrupted: flows.doing ? null : moving ?? null,
      backup: { at: at ?? null, late: seen.host !== undefined && !trial() && !flows.pcHolds() && now() - (at ?? 0) > LATE_MS },
      books: booksState(),
      revoking: { host: revoke.host.length, pc: revoke.pc.length },
      kbars: { dir: synced?.dir ?? null, at: synced?.at ?? null, copied: synced?.copied ?? null, bytes: synced?.bytes ?? null, doing: kbars ?? null },
      logsAt: logsAt ?? null, versions: versions ?? null,
    };
  }

  /** 兩邊的版本：'same'、'pc-old'（主機的那一版這台電腦還沒有）、'host-old'；看不出來是 undefined。 */
  const compareVersions = async (theirs) => {
    if (!/^[0-9a-f]{40}$/.test(theirs ?? '')) { versions = undefined; return; }
    const head = await capture('git', ['-C', repo, 'rev-parse', 'HEAD'], { timeoutMs: 10_000 });
    const mine = head.stdout.trim();
    if (head.code !== 0 || !/^[0-9a-f]{40}$/.test(mine)) { versions = undefined; return; }
    if (mine === theirs) { versions = 'same'; return; }
    versions = (await capture('git', ['-C', repo, 'merge-base', '--is-ancestor', theirs, 'HEAD'], { timeoutMs: 10_000 })).code === 0 ? 'host-old' : 'pc-old';
  };

  const drop = (side, done) => { store.save({ revoke: { ...store.data.revoke, [side]: store.data.revoke[side].filter((id) => !done.includes(id)) } }); };
  const wanted = (side, more) => { store.save({ revoke: { ...store.data.revoke, [side]: [...new Set([...store.data.revoke[side], ...more])] } }); };
  /** 撤銷了、本來就撤銷了都算做到。 */
  const revokeOn = {
    host: async (id) => { const answer = await client.call('revoke-device', { id }); return answer.ok || answer.code === 'no-device'; },
    pc: (id) => local.revoke(id),
  };
  const forget = (id) => {
    const file = namesFile(env);
    const names = loadNames(file);
    if (!(id in names)) return;
    delete names[id];
    try { saveNames(file, names); } catch { /* 名字沒刪到不影響撤銷 */ }
  };
  /** 沒撤銷到的再試一次。 */
  const retry = async (side) => {
    const done = [];
    for (const id of store.data.revoke[side]) if (await revokeOn[side](id)) { done.push(id); forget(id); }
    if (done.length) drop(side, done);
  };

  let saidAt = -Infinity;
  let triedAt = -Infinity;
  let booksTriedAt = -Infinity;
  /** 上次問這台電腦有沒有帳務：開著時一小時問一次。 */
  let booksAskedAt = -Infinity;
  /** 正在做的每日備份。 */
  let daily;
  let asking;
  /** 這台電腦可能剛更新過：兩邊的版本要再比一次。 */
  let again = false;
  /** 這台電腦開著：跟主機說在用。 */
  const sayOn = async (here) => {
    if (!trial() && elapsed() - saidAt >= IN_USE_EVERY_MS && ['running', 'starting', 'stopping'].includes(here ?? await local.state()) && (await flows.sayUse(true)).ok) saidAt = elapsed();
  };
  const look = async () => {
    const here = await local.state();
    // 不等主機：連不到時要等好幾秒。
    if (here !== seen.pc) { seen = { ...seen, pc: here }; say(); }
    if (here === 'running' && store.data.revoke.pc.length) await retry('pc');
    if (!store.data.host) return;
    const asked = await flows.ask();
    if (!asked.ok) { seen = { ...seen, host: undefined, error: { code: asked.code, text: asked.error } }; return; }
    const changed = seen.host?.version !== asked.result.version;
    seen = { ...seen, host: asked.result, error: undefined };
    // 最先說：不管是不是從面板開的，兩份同時登入券商會互相踢掉。
    await sayOn(here);
    if (Math.abs(now() - (store.data.seenAt ?? 0)) > 60_000) store.note({ seenAt: now() });
    if (changed || again || versions === 'pc-old') { again = false; await compareVersions(asked.result.version); }
    if (store.data.revoke.host.length) await retry('host');
    if (trial()) return;
    // 有一邊好好開著：上次做到一半的不用再提。
    if (store.data.moving && (here === 'running' || asked.result.server === 'running')) store.save({ moving: undefined });
    if (here === 'off' || here === 'missing') await flows.tellNewer(asked.result);
  };
  const askBooks = async () => {
    if (seen.pc !== 'running' || !store.data.host) { booksAskedAt = -Infinity; return; }
    // 問不到的（還沒開好）過一分鐘再問。
    if (elapsed() - booksAskedAt >= RETRY_MS) booksAskedAt = await books.look() ? elapsed() : elapsed() - RETRY_MS + 60_000;
  };
  /** 看一次兩邊；在做別的事時不看。 */
  const glance = async () => {
    // 備份帳務不改變什麼，照樣看。
    if (flows.doing && flows.doing !== 'back-up-books') {
      // 換到一半做帳務的時候別的都不看，只照樣說這台電腦在用。
      if (flows.talking) beat ??= sayOn().catch(() => {}).finally(() => { beat = undefined; });
      return;
    }
    beat ??= look().catch(() => { /* 存不進去、讀不到：下次再看 */ }).finally(() => { beat = undefined; say(); });
    await beat;
    if (flows.doing) return;
    // 問帳務要多開一個程式：不讓做完的事等它。
    asking ??= askBooks().catch(() => {}).finally(() => { asking = undefined; say(); });
    daily ??= backUps().catch(() => { /* 一小時後再試 */ }).finally(() => { daily = undefined; });
  };
  /** 到了就做一次每天的備份。 */
  const backUps = async () => {
    const due = seen.host !== undefined && !trial() && !flows.pcHolds() && now() - (lastBackup() ?? 0) >= DAY_MS && elapsed() - triedAt >= RETRY_MS;
    if (due && !flows.doing) { triedAt = elapsed(); await flows.backUp(); }
    await asking;
    if (!store.data.books.code || trial() || flows.doing || elapsed() - booksTriedAt < RETRY_MS) return;
    // 用哪一邊就備份哪一邊的：接手的那幾天只有這台電腦有。
    const s = booksState();
    const side = flows.pcHolds() ? seen.pc === 'running' && s?.pc && 'pc' : s?.host && 'host';
    if (side && now() - (s.at[side] ?? 0) >= DAY_MS) { booksTriedAt = elapsed(); await flows.backUpBooks(); say(); }
  };

  /** 做完馬上再看一次，畫面才對；備份不等它，做完的事先回答。 */
  const then = (work) => async (args) => { const answer = await work(args); await glance(); return answer; };
  const tick = async () => { await glance(); await daily; };
  /** 換連接的設定：換到一半、同步到一半時不換。 */
  const settings = async (name, work) => (kbars ? no('busy', '正在同步 K 棒，等它做完') : flows.one(name, work));
  const listOf = async (side) => {
    const fresh = side === 'host' ? await client.call('devices').then((answer) => (answer.ok && Array.isArray(answer.result) ? answer.result : undefined)) : await local.devices();
    if (fresh) store.save({ devices: { ...store.data.devices, [side]: fresh.map(({ id, label, createdAt, lastSeenAt, revoked }) => ({ id, label, createdAt, lastSeenAt, revoked })) } });
    const known = fresh ?? store.data.devices[side];
    const pending = store.data.revoke[side];
    // 記得的清單：還沒撤銷到的先不列成能用的。
    return { known: known !== undefined, fresh: fresh !== undefined, revoking: pending.length, ...shapeDevices((known ?? []).filter((one) => !pending.includes(one.id)), now(), loadNames(namesFile(env))) };
  };

  const actions = {
    state: async () => yes(state()),
    look: async () => { again = true; await glance(); return yes(state()); },

    /** 用 `./istock panel` 印的網址與配對碼連接。forgot 是上一台主機上還沒撤銷到、現在不會再補做的有幾台。 */
    connect: then(({ address, code }) => settings('connect', async () => {
      const right = parseAddress(address);
      if (!right) return no('bad-address', '網址不對：要整個貼上，像 https://…ts.net:8443');
      if (typeof code !== 'string' || !code.trim() || code.length > 40) return no('bad-code', '要填配對碼');
      const paired = await connect({ address: right }).call('pair', { code: code.trim() });
      if (!paired.ok) return paired.code === 'bad-key' ? no('bad-code', '配對碼不對或過期了：在主機上再產生一次') : paired;
      const { id, key } = paired.result ?? {};
      if (typeof id !== 'string' || typeof key !== 'string') return no('bad-answer', '主機的回答看不懂：主機或電腦的版本可能太舊');
      const { host: before, was = before && hostId(before.address), revoke } = store.data;
      // 換了一台主機：記得的世代、清單、待撤銷的都是上一台的。
      const other = was !== hostId(right);
      const fresh = { hostGeneration: undefined, pcCounts: false, unsure: undefined, moving: undefined, trial: false, newest: store.data.pcGeneration ?? 0, revoke: { ...revoke, host: [] }, devices: { ...store.data.devices, host: undefined }, books: { ...store.data.books, fresh: store.data.books.pc, todo: undefined, confirm: { ...store.data.books.confirm, host: false } } };
      await store.saveHost({ address: right, key, id }, { ...(other ? fresh : {}), was: undefined });
      await load();
      return yes({ forgot: other ? revoke.host.length : 0 });
    })),
    /** 不連了：主機那邊也撤銷這個面板。told 是 false 時要到主機的終端機撤銷；revoking 是主機上還有幾台弄丟的裝置沒撤銷。 */
    disconnect: then(() => settings('disconnect', async () => {
      const { host, uploads } = store.data;
      if (!host) return yes({ told: true });
      // K 棒還沒換給過主機：之後不再經過這裡開，現在就讓這台電腦照舊上傳；伺服器關著做不到的，給使用者那一行。
      const line = uploads && !await local.notStandby() ? local.adminLine('kbars-standby off') : undefined;
      const answer = await client.call('revoke-panel', { id: host.id });
      store.save({ host: undefined, was: hostId(host.address) });
      await load();
      return yes({ told: answer.ok || answer.code === 'bad-key' || answer.code === 'no-panel', id: host.id, revoking: store.data.revoke.host.length, ...(line ? { line } : {}) });
    })),

    'take-over': then(({ sure, choice }) => flows.takeOver({ sure: sure === true, choice })),
    'hand-back': then(({ choice }) => flows.handBack({ choice })),
    'start-pc': then(({ sure }) => flows.startPc({ sure: sure === true })),
    'stop-pc': then(() => flows.stopPc()),
    'start-host': then(() => flows.startHost()),
    'stop-host': then(() => flows.plain('stop')),
    update: then(({ anytime }) => flows.plain('update', { anytime: anytime === true })),
    compare: () => flows.compare(),
    'back-up': then(() => flows.backUp()),

    /** 帳務（books.mjs）。復原碼只在使用者要看的時候經過這裡，不記、不印。 */
    'books-code': () => books.code(),
    'books-kept': async ({ id }) => { const answer = await books.kept(id); say(); return answer; },
    'back-up-books': then(() => flows.backUpBooks()),
    'books-merge': then(({ to, same, from }) => (!['host', 'pc'].includes(to) || (same !== undefined && !(Array.isArray(same) && same.every((one) => typeof one === 'string'))) ? no('bad-args', '內容不對') : flows.mergeBooks({ to, same, from }))),
    'books-line': async () => yes(['accounting-confirm', 'accounting-auto on'].map(local.adminLine)),
    'books-confirmed': async ({ side }) => { books.note({ confirm: { ...store.data.books.confirm, [side === 'pc' ? 'pc' : 'host']: false } }); say(); return yes(); },
    'books-release': async ({ side }) => { const from = side === 'pc' ? 'pc' : 'host'; books.files.release(from); books.nothing(from, 'held'); say(); return yes(); },
    'books-skip': async ({ to }) => { books.skip(to); say(); return yes(); },
    /** 刪掉這台電腦上全部的帳務備份：主機上的刪掉之後才給按。回還剩幾份。 */
    'books-drop': async () => {
      if (!booksState()?.orphan) return no('not-now', '主機上還有帳務，備份先留著');
      const left = books.files.clear();
      if (!left) for (const [to, from] of [['host', 'backup'], ['host', 'held'], ['pc', 'held']]) books.nothing(to, from);
      say();
      return yes({ left });
    },

    /** 兩邊各列各的：同一支手機在兩邊的代號不一樣。 */
    devices: async () => yes({ host: await listOf('host'), pc: await listOf('pc') }),
    'pair-device': () => client.call('pair-device'),
    /** 撤銷兩邊勾到的；現在做不到的先記著，那一邊下次開之前或連上時補做。回每一邊還有幾台沒做到。 */
    revoke: async ({ host = [], pc: here = [] }) => {
      if (!isIds(host) || !isIds(here)) return no('bad-args', '裝置代號不對');
      // 先記著再做：做到一半關掉也不會忘。
      wanted('host', host);
      wanted('pc', here);
      if (host.length) await retry('host');
      if (here.length && await local.state() === 'running') await retry('pc');
      say();
      const left = (side, list) => list.filter((id) => store.data.revoke[side].includes(id)).length;
      return yes({ host: left('host', host), pc: left('pc', here) });
    },

    /** 值只經過這裡送給主機，不記、不印。 */
    'set-secret': ({ name, value }) => client.call('set-secret', { name, value }),
    'keys-close': then(() => client.call('keys-close')),
    'support-ends': then(({ day }) => client.call('support-ends', { day: day ?? null })),

    kbars: async ({ dir }) => {
      if (kbars) return no('busy', '正在同步');
      if (!seen.host) return no(seen.error?.code ?? 'unreachable', seen.error?.text ?? '連不到主機');
      if (trial()) return no('trial', '主機還在用模擬行情試跑，K 棒不是真的，不同步');
      if (flows.doing && flows.doing !== 'back-up-books') return no('busy', '上一件還在做，等它做完');
      const inUse = () => (flows.pcHolds() || flows.doing === 'take-over' ? no('pc-holds', '現在用的是這台電腦：換回主機之後再同步') : undefined);
      if (inUse()) return inUse();
      kbars = {};
      say();
      try {
        const answer = await syncKbars({ client, dir: dir ?? store.data.kbars?.dir ?? '', previous: store.data.kbars, stop: inUse, progress: (doing) => { kbars = doing; say(); } });
        const { result } = answer;
        if (result) store.save({ kbars: { ...result, removed: undefined, at: answer.ok ? now() : store.data.kbars?.at } });
        return answer.ok ? yes({ copied: result.copied, bytes: result.bytes, removed: result.removed }) : no(answer.code, answer.error);
      } finally { kbars = undefined; say(); }
    },
    logs: async () => {
      const answer = await fetchLogs({ client, folder: join(folder, 'logs') });
      if (answer.ok) store.save({ logsAt: now() });
      return answer;
    },
  };

  return {
    load,
    tick,
    state,
    get busy() { return flows.doing !== undefined; },
    /** 做一個動作；不丟例外。 */
    async run(name, args) {
      if (!Object.hasOwn(actions, name)) return no('no-action', '不認得的動作');
      try { return await actions[name](args && typeof args === 'object' ? args : {}); } catch (error) { return no('failed', `沒有做成（${error?.code ?? error?.name ?? '不明'}）`); }
    },
  };
}
