// 接手與換回（docs/tasks/linux-host.md 3.5）：資料跟著換，兩台不同時開。
// - 先停一邊、拿到它的資料、放進另一邊，才開另一邊。中途沒做成就把原本開著的那一邊開回去，不會兩邊都關著沒人說。
// - 兩邊都改過時不自己選：回 both-changed（或 old-generation）和兩邊各有什麼（compare），使用者選了再帶 choice 做一次。
//   沒留的那一份一定先存了一份：放進去的那一邊自己備份原本的，另一邊的資料包留在這台電腦的備份裡。
// - 連不到主機時不知道它是不是還開著：要使用者說確定關了（sure）才用備份接手；每次按都先再問主機一次，連得到就走平常的。
// 同一時間只做一件；開始之前等 settled（每 30 秒說的那一句還在路上）：晚到的「我在用」會把剛說的「停好了」蓋掉。
// 每個動作回 { ok: true, result } 或 { ok: false, code, error, compare? }。
import { PACKAGE_MAX, UserDataError } from '../../apps/server/src/storage/user-package.ts';

const no = (code, error, more) => ({ ok: false, code, error, ...more });
const REFUSED = new Set(['both-changed', 'old-generation']);
const max = (...generations) => Math.max(0, ...generations.filter((one) => Number.isSafeInteger(one)));

export function createFlows({ store, host, local, backups, progress = () => {}, settled = async () => {}, wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) }) {
  let doing;
  let running = Promise.resolve();
  /** 停了一邊之後、換好之前：做不成就把它開回去。 */
  let undo;
  const back = async (answer) => { await undo?.(); return answer; };
  const attempt = async (work) => {
    try {
      await settled();
      return await work();
    } catch (error) {
      // 作業系統與 SQLite 的錯誤只說代碼：文字裡有路徑。
      return back(error instanceof UserDataError ? no(error.code, error.message) : no('failed', `沒有做成（${error?.code ?? error?.name ?? '不明'}）`));
    } finally {
      undo = undefined;
      doing = undefined;
      progress(undefined);
    }
  };
  /** 一次一件：前一件還在做就不做；是自己在做的每日備份的話，等它做完。 */
  const one = async (name, work) => {
    if (doing === 'back-up') await running;
    if (doing) return no('busy', '上一件還在做，等它做完');
    doing = name;
    running = attempt(work);
    return running;
  };
  const step = (text) => { progress(text); };

  /** 主機現在的樣子；順便記得聽過第幾代。 */
  const ask = async () => {
    const answer = await host().call('status');
    if (answer.ok) store.heard(answer.result.generation, answer.result.newest);
    return answer;
  };
  /** 模擬行情的主機只是試跑：不和這台電腦換來換去，也不要它待命。 */
  const TRIAL = no('trial', '主機還在用模擬行情試跑：換成真的行情之後才能換過去');
  const isTrial = (status) => status.source !== 'sinopac';

  /** 從主機拿一份資料包，存進備份。 */
  const pull = async () => {
    const part = backups.part();
    const got = await host().download('export', {}, part, PACKAGE_MAX);
    if (!got.ok) return got;
    return { ok: true, result: backups.keep(part, 'host') };
  };

  /** 停主機、待命以外的平常動作：別的事在做的時候不插隊。 */
  const plain = (name, args) => one(name, () => host().call(name, args));

  /** 換到這台電腦。choice：'host' 留主機（備份）的、'pc' 留這台電腦的。 */
  const takeOver = ({ sure = false, choice } = {}) => one('take-over', async () => {
    const state = await local.state();
    if (state === 'missing') return no('no-service', '這台電腦還沒有裝 iStock 的服務');
    if (state !== 'off') return no('pc-on', '這台電腦的伺服器已經開著，或正要開');
    step('ask-host');
    const asked = await ask();
    let file;
    if (asked.ok) {
      if (isTrial(asked.result)) return TRIAL;
      // 那一步沒有回話時，這台電腦可能已經開了：關著才把主機開回去。
      if (asked.result.want === 'on') undo = async () => { if (await local.state() === 'off') await host().call('start'); };
      step('stop-host');
      const stopped = await host().call('standby');
      if (!stopped.ok) return back(stopped);
      step('pack');
      const pulled = await pull();
      if (!pulled.ok && pulled.code !== 'no-data') return back(pulled);
      file = pulled.ok ? pulled.result.file : undefined;
    } else {
      const latest = backups.latest();
      // 主機可能只是連不到、其實還開著：兩份同時登入券商會互相踢掉。
      if (!sure) return no(asked.code, asked.error, { backup: latest ? { at: latest.info.exportedAt, from: latest.from, info: latest.info } : null });
      file = latest?.file;
    }
    step('put');
    const known = { newest: store.data.newest, revoke: store.data.revoke.pc };
    // 沒有東西可以放：就用這台電腦原本的。
    const job = file && choice !== 'pc' ? { do: 'take', file, discard: choice === 'host', ...known } : { do: 'keep', ...known };
    const done = await local.elevate(job);
    if (!done.ok) {
      return back(REFUSED.has(done.code) ? no(done.code, done.error, { compare: { host: done.package, pc: done.pc } }) : done);
    }
    undo = undefined;
    const { generation, revoked } = done.result;
    store.save({ holder: 'pc', pcGeneration: generation, newest: max(store.data.newest, generation), ...(revoked ? { revoke: { ...store.data.revoke, pc: [] } } : {}) });
    if (asked.ok) await host().call('in-use', { using: true, generation });
    if (!revoked) return no('not-revoked', '資料換過來了，但弄丟的裝置還沒撤銷成，先不開：再按一次開始');
    step('start-pc');
    // 服務在跑不算好了：等伺服器回應。
    if (!await local.start()) return no('not-started', '資料換過來了，但這台電腦的伺服器沒有開好：按開始再試一次');
    return { ok: true, result: { generation } };
  });

  /** 主機開好了沒；最多等 3 分鐘。 */
  const untilRunning = async () => {
    for (let i = 0; i < 60; i++) {
      const { ok, result } = await ask();
      if (ok && result.server === 'running') return true;
      await wait(3000);
    }
    return false;
  };

  /** 換回主機。這台電腦的伺服器可以開著，也可以早就關了。choice 同上。 */
  const handBack = ({ choice } = {}) => one('hand-back', async () => {
    step('ask-host');
    const asked = await ask();
    if (!asked.ok) return asked;
    if (isTrial(asked.result)) return TRIAL;
    const before = await local.state();
    if (before === 'missing') return no('no-service', '這台電腦還沒有裝 iStock 的服務');
    const wasOn = before !== 'off';
    if (!wasOn && asked.result.want === 'on') return no('host-on', '主機本來就開著');
    // 主機可能不知道這台電腦在用而開著。
    step('stop-host');
    const stopped = await host().call('standby');
    if (!stopped.ok) return stopped;
    step('stop-pc');
    if (wasOn) undo = () => local.start();
    const part = backups.part();
    const packed = await local.elevate({ do: 'give', file: part });
    if (!packed.ok) { backups.drop(part); return back(packed); }
    const { file, info } = backups.keep(part, 'pc');
    store.save({ pcGeneration: info.generation, newest: max(store.data.newest, info.generation) });
    // 說停好了，主機才肯換資料。
    const said = await host().call('in-use', { using: false, generation: info.generation });
    if (!said.ok) return back(said);

    step('put');
    const known = max(asked.result.generation, asked.result.newest, info.generation);
    let put = choice === 'host' ? await host().call('use-this-data') : await host().upload(choice === 'pc' ? 'import-discard' : 'import', file);
    if (put.code === 'unreachable') {
      // 可能放好了、只是沒收到回答：放好的話主機的世代會變新。
      await wait(3000);
      const again = await ask();
      if (again.ok && again.result.generation > known) put = { ok: true, result: { generation: again.result.generation } };
    }
    if (!put.ok) {
      const theirs = REFUSED.has(put.code) ? await host().call('user-data') : undefined;
      return back(theirs ? no(put.code, put.error, { compare: { host: theirs.ok ? theirs.result : null, pc: info } }) : put);
    }
    undo = undefined;
    store.save({ holder: 'host', newest: max(store.data.newest, put.result.generation) });
    step('start-host');
    const started = await host().call('start');
    if (!started.ok) return no('not-started', `資料換過去了，但主機沒有開：${started.error}`);
    if (!await untilRunning()) return no('not-started', '資料換過去了，主機還沒開好：過幾分鐘再看');
    // 主機壞掉時才有這一代的可以用；沒做成的話每天的備份會再做。
    await pull();
    return { ok: true, result: { generation: put.result.generation } };
  });

  /** 開這台電腦的：只有資料本來就在這一台時；不然要先接手。 */
  const startPc = ({ sure = false } = {}) => one('start-pc', async () => {
    if (store.data.holder !== 'pc' || store.data.pcGeneration === undefined || store.data.pcGeneration < store.data.newest) return no('take-over-first', '主機的資料比較新，或還沒換過來：按「換過來」');
    step('ask-host');
    const asked = await ask();
    if (asked.ok && !isTrial(asked.result)) {
      if (asked.result.generation > store.data.pcGeneration) return no('take-over-first', '主機的資料比較新：按「換過來」');
      step('stop-host');
      const said = await host().call('in-use', { using: true, generation: store.data.pcGeneration });
      if (!said.ok) return said;
    } else if (!asked.ok && !sure) return asked;
    step('start-pc');
    const { pc: revoke } = store.data.revoke;
    if (revoke.length) {
      const done = await local.elevate({ do: 'start', revoke });
      if (!done.ok) return done;
      if (!done.result.revoked) return no('not-revoked', '弄丟的裝置還沒撤銷成，先不開：再試一次');
      store.save({ revoke: { ...store.data.revoke, pc: [] } });
    }
    return await local.start() ? { ok: true, result: {} } : no('not-started', '這台電腦的伺服器沒有開好');
  });

  /** 停這台電腦的。資料還在這一台：主機維持待命，等換回。 */
  const stopPc = () => one('stop-pc', async () => {
    step('stop-pc');
    if (!await local.stop()) return no('not-stopped', '這台電腦的伺服器停不下來');
    // 主機不用等 90 秒才知道。連不到就算了：不說的話它自己會等。
    const asked = await ask();
    if (asked.ok && !isTrial(asked.result)) await host().call('in-use', { using: false, generation: store.data.pcGeneration ?? 0 });
    return { ok: true, result: {} };
  });

  /** 開主機的：這台電腦開著時不開（兩份會同時登入券商）。 */
  const startHost = () => one('start-host', async () => {
    const asked = await ask();
    if (!asked.ok) return asked;
    if (!isTrial(asked.result) && !['off', 'missing'].includes(await local.state())) return no('pc-on', '這台電腦的伺服器開著：按「換回主機」');
    step('start-host');
    return host().call('start');
  });

  /** 兩邊各有什麼，並排給使用者看；什麼都不改。 */
  const compare = () => one('compare', async () => {
    const theirs = await host().call('user-data');
    if (!theirs.ok) return theirs;
    const own = await local.elevate({ do: 'info' });
    if (!own.ok) return own;
    if (own.result.pc) store.save({ pcGeneration: own.result.pc.generation, newest: max(store.data.newest, own.result.pc.generation) });
    return { ok: true, result: { host: theirs.result, pc: own.result.pc } };
  });

  /** 每天一次的備份：資料在主機的時候才做。 */
  const backUp = () => one('back-up', async () => {
    const asked = await ask();
    if (!asked.ok) return asked;
    if (isTrial(asked.result)) return TRIAL;
    if (store.data.holder === 'pc') return no('pc-holds', '現在用的是這台電腦的資料，換回主機之後才備份');
    const pulled = await pull();
    return pulled.ok ? { ok: true, result: { at: pulled.result.info.exportedAt, info: pulled.result.info } } : pulled;
  });

  return { takeOver, handBack, startPc, stopPc, startHost, compare, backUp, plain, ask, isTrial, get doing() { return doing; } };
}
