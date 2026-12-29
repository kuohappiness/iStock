// 接手與換回（docs/tasks/linux-host.md 3.5）：資料跟著換，兩台不同時開。
// - 先停一邊、拿到它的資料、放進另一邊，才開另一邊。中途沒做成就把原本開著的那一邊開回去；開不回去、兩邊都關著時一定說（bothOff）。
// - 兩邊都改過時不自己選：回 both-changed（或 old-generation）和兩邊各有什麼（compare），使用者選了再帶 choice 做一次。
//   沒留的那一份先存進這台電腦的備份，另外放、不跟每天的一起輪替（backups.mjs 的 aside）。
// - 連不到主機時不知道它是不是還開著：要使用者說確定關了（sure）才用備份接手；每次按都先再問主機一次，連得到就走平常的。
// - 哪一邊開之前都先撤銷欠著的裝置，沒撤銷成就不開。
// 同一時間只做一件；開始之前等 settled（每 30 秒說的那一句還在路上）：晚到的「我在用」會把剛說的「停好了」蓋掉。
// 每個動作回 { ok: true, result } 或 { ok: false, code, error, compare?, bothOff? }。
import { PACKAGE_MAX, UserDataError } from '../../apps/server/src/storage/user-package.ts';

const no = (code, error, more) => ({ ok: false, code, error, ...more });
const REFUSED = new Set(['both-changed', 'old-generation']);
const max = (...generations) => Math.max(0, ...generations.filter((one) => Number.isSafeInteger(one)));
const said = (error) => (error instanceof UserDataError ? no(error.code, error.message) : no('failed', `沒有做成（${error?.code ?? error?.name ?? '不明'}）`));
const isOff = (state) => state === 'off' || state === 'missing';

/** revokeHost 撤銷主機上欠著的，全部做到才是 true；revoked 記下這台電腦上的這幾台做到了。 */
export function createFlows({ store, host, local, backups, revokeHost, revoked, progress = () => {}, settled = async () => {}, wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) }) {
  let doing;
  let running = Promise.resolve();
  /** 停了一邊之後、換好之前：做不成就把它開回去，回有沒有一邊是開著的。 */
  let undo;
  const back = async (answer) => {
    const on = undo ? await undo().catch(() => false) : true;
    undo = undefined;
    return on ? answer : bothOff(answer);
  };
  const bothOff = (answer) => ({ ...answer, error: `${answer.error}。現在兩邊可能都關著`, bothOff: true });
  const attempt = async (work) => {
    try {
      await settled();
      return await work();
    } catch (error) {
      // 作業系統與 SQLite 的錯誤只說代碼：文字裡有路徑。
      return back(said(error));
    } finally {
      undo = undefined;
      doing = undefined;
      if (store.data.moving) try { store.save({ moving: undefined }); } catch { /* 下次看到一邊開著就清掉 */ }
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
  /** 要開始停了：先記下來，面板做到一半被關掉時，下次開才說得出來。 */
  const moving = () => { store.save({ moving: doing }); };

  /** 模擬行情的主機只是試跑：不和這台電腦換來換去，也不要它待命；它的世代也不算數。 */
  const TRIAL = no('trial', '主機還在用模擬行情試跑：換成真的行情之後才能換過去');
  const isTrial = (status) => status.source !== 'sinopac';
  /** 主機現在的樣子；順便記得它是第幾代、聽過第幾代。 */
  const ask = async () => {
    const answer = await host().call('status');
    if (answer.ok) store.heard(answer.result, isTrial(answer.result));
    return answer;
  };
  /** 最新的資料在這台電腦：每換一次世代就變新，所以看世代，不另外記。 */
  const pcHolds = () => { const { pcGeneration, hostGeneration, newest } = store.data; return pcGeneration !== undefined && pcGeneration >= newest && pcGeneration > (hostGeneration ?? -1); };
  /** 電腦關著、但資料比主機聽過的新（主機那時候停電）：告訴它，它才不會用舊的開。 */
  const tellNewer = async ({ generation, newest }) => {
    const mine = store.data.pcGeneration;
    if (mine === undefined || mine <= max(generation, newest)) return true;
    return (await host().call('in-use', { using: false, generation: mine })).ok;
  };

  /** 從主機拿一份資料包，存進備份。 */
  const pull = async (aside = false) => {
    const part = backups.part();
    const got = await host().download('export', {}, part, PACKAGE_MAX);
    if (!got.ok) return got;
    try { return { ok: true, result: backups.keep(part, 'host', aside) }; } catch (error) { return said(error); }
  };

  /** 停主機、待命以外的平常動作：別的事在做的時候不插隊。 */
  const plain = (name, args) => one(name, () => host().call(name, args));

  /** 開主機：先撤銷欠著的。 */
  const openHost = async () => (await revokeHost() ? host().call('start') : no('not-revoked', '弄丟的裝置在主機上還沒撤銷成，先不開：再試一次'));
  /** 開這台電腦的：先撤銷欠著的；服務在跑不算好了，等伺服器回應。 */
  const openPc = async () => {
    const { pc: revoke } = store.data.revoke;
    if (revoke.length) {
      const done = await local.elevate({ do: 'start', revoke });
      if (!done.ok) return done;
      if (!done.result.revoked) return no('not-revoked', '弄丟的裝置在這台電腦上還沒撤銷成，先不開：按開始再試一次');
      revoked(revoke);
    }
    return await local.start() ? { ok: true, result: {} } : no('not-started', '這台電腦的伺服器沒有開好：按開始再試一次');
  };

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
      moving();
      // 那一步沒有回話時，這台電腦可能已經開了：關著才把主機開回去。
      if (asked.result.want === 'on') undo = async () => !isOff(await local.state()) || (await openHost()).ok;
      step('stop-host');
      const stopped = await host().call('standby');
      if (!stopped.ok) return back(stopped);
      step('pack');
      const pulled = await pull(choice === 'pc');
      if (!pulled.ok && pulled.code !== 'no-data') return back(pulled);
      file = pulled.ok ? pulled.result.file : undefined;
    } else {
      const latest = backups.latest();
      // 主機可能只是連不到、其實還開著：兩份同時登入券商會互相踢掉。
      if (!sure) return no(asked.code, asked.error, { backup: latest ? { at: latest.at, from: latest.from, info: latest.info } : null });
      file = latest?.file;
    }
    step('put');
    const known = { newest: store.data.newest, revoke: store.data.revoke.pc };
    // 沒有東西可以放：就用這台電腦原本的。留主機的時，電腦那一份先存下來。
    const left = choice === 'host' ? backups.part() : undefined;
    const done = await local.elevate(file && choice !== 'pc' ? { do: 'take', file, discard: choice === 'host', left, ...known } : { do: 'keep', ...known });
    if (left && done.ok && done.result.left) backups.keep(left, 'pc', true);
    if (!done.ok) {
      if (left) backups.drop(left);
      return back(REFUSED.has(done.code) ? no(done.code, done.error, { compare: { host: done.package, pc: done.pc } }) : done);
    }
    undo = undefined;
    const { generation } = done.result;
    store.save({ pcGeneration: generation, newest: max(store.data.newest, generation) });
    if (done.result.revoked) revoked(known.revoke);
    if (asked.ok) await host().call('in-use', { using: true, generation });
    if (!done.result.revoked) return bothOff(no('not-revoked', '資料換過來了，但弄丟的裝置還沒撤銷成，先不開：按開始再試一次'));
    step('start-pc');
    if (!await local.start()) return bothOff(no('not-started', '資料換過來了，但這台電腦的伺服器沒有開好：按開始再試一次'));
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
    if (!wasOn && asked.result.want === 'on' && !pcHolds()) return no('host-on', '主機本來就開著，用的也是最新的資料');
    // 主機可能不知道這台電腦在用而開著，用的是舊的：停了就不開回去，沒做成時說兩邊都關著。
    moving();
    if (!wasOn && asked.result.want === 'on') undo = async () => false;
    step('stop-host');
    const stopped = await host().call('standby');
    if (!stopped.ok) return back(stopped);
    // 留電腦的時，主機那一份也要在使用者手上。
    if (choice === 'pc') {
      step('pack');
      const pulled = await pull(true);
      if (!pulled.ok && pulled.code !== 'no-data') return back(pulled);
    }
    step('stop-pc');
    if (wasOn) undo = async () => (await openPc()).ok;
    const part = backups.part();
    const packed = await local.elevate({ do: 'give', file: part });
    if (!packed.ok) { backups.drop(part); return back(packed); }
    const { file, info } = backups.keep(part, 'pc', choice === 'host');
    store.save({ pcGeneration: info.generation, newest: max(store.data.newest, info.generation) });
    // 說停好了，主機才肯換資料。
    const told = await host().call('in-use', { using: false, generation: info.generation });
    if (!told.ok) return back(told);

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
    store.save({ hostGeneration: put.result.generation, newest: max(store.data.newest, put.result.generation) });
    step('start-host');
    const started = await openHost();
    if (!started.ok) return bothOff(no('not-started', `資料換過去了，但主機沒有開：${started.error}`));
    if (!await untilRunning()) return no('not-started', '資料換過去了，主機還沒開好：過幾分鐘再看');
    // 主機壞掉時才有這一代的可以用。沒做成不算換回失敗，每天的備份會再做。
    await pull().catch(() => {});
    return { ok: true, result: { generation: put.result.generation } };
  });

  /** 開這台電腦的：最新的資料在這一台才行，不然要先接手。主機只是試跑時照平常開。 */
  const startPc = ({ sure = false } = {}) => one('start-pc', async () => {
    step('ask-host');
    const asked = await ask();
    if (!store.data.trial) {
      if (!pcHolds()) return no('take-over-first', '主機的資料比較新，或還沒換過來：按「換過來」');
      if (!asked.ok && !sure) return asked;
      if (asked.ok) {
        moving();
        step('stop-host');
        const told = await host().call('in-use', { using: true, generation: store.data.pcGeneration });
        if (!told.ok) return told;
      }
    }
    step('start-pc');
    const opened = await openPc();
    return opened.ok || store.data.trial ? opened : bothOff(opened);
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

  /** 開主機的：這台電腦開著、或它的資料比較新時不開。 */
  const startHost = () => one('start-host', async () => {
    const asked = await ask();
    if (!asked.ok) return asked;
    if (!isTrial(asked.result)) {
      if (!isOff(await local.state())) return no('pc-on', '這台電腦的伺服器開著：按「換回主機」');
      if (pcHolds()) return no('hand-back-first', '這台電腦的資料比較新：按「換回主機」');
    }
    step('start-host');
    return openHost();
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

  /** 每天一次的備份：最新的資料在主機的時候才做。 */
  const backUp = () => one('back-up', async () => {
    const asked = await ask();
    if (!asked.ok) return asked;
    if (isTrial(asked.result)) return TRIAL;
    if (pcHolds()) return no('pc-holds', '現在用的是這台電腦的資料，換回主機之後才備份');
    const pulled = await pull();
    return pulled.ok ? { ok: true, result: { at: pulled.result.at, info: pulled.result.info } } : pulled;
  });

  return { one, takeOver, handBack, startPc, stopPc, startHost, compare, backUp, plain, ask, isTrial, pcHolds, tellNewer, get doing() { return doing; } };
}
