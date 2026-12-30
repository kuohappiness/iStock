// 接手與換回（docs/tasks/linux-host.md 3.5）：資料跟著換，兩台不同時開。
// - 先停一邊、拿到它的資料、放進另一邊，才開另一邊。中途沒做成就把原本開著的那一邊開回去；開不回去、兩邊都關著時一定說（bothOff）。
// - 兩邊都改過時不自己選：回 both-changed（或 old-generation）和兩邊各有什麼（compare），使用者選了再帶 choice 做一次。
//   沒留的那一份先存進這台電腦的備份，另外放、不跟每天的一起輪替（backups.mjs 的 aside）。
// - 連不到主機時不知道它是不是還開著：要使用者說確定關了（sure）才用備份接手；每次按都先再問主機一次，連得到就走平常的。
// - 哪一邊開之前都先撤銷欠著的裝置，沒撤銷成就不開。
// - 帳務（books.mjs）跟著換，但兩邊合併、不看誰新；沒合成不擋看盤的切換，留一個待辦（store 的 books.todo），之後可以再按（mergeBooks）。
//   放進主機在這台電腦還開著時就做，放進這台電腦在它開好之後做：不會多斷線。換的途中最多等 booksMs，太久就停下來、接著換。
//   使用者要做別的時，自己在做的帳務備份馬上停下來讓他。
// 同一時間只做一件；開始之前等 settled（每 30 秒說的那一句還在路上）：晚到的「我在用」會把剛說的「停好了」蓋掉。
// 每個動作回 { ok: true, result } 或 { ok: false, code, error, compare?, bothOff? }。
import { PACKAGE_MAX, UserDataError } from '../../apps/server/src/storage/user-package.ts';
import { BOTH_OFF } from './ui-text.mjs';

const no = (code, error, more) => ({ ok: false, code, error, ...more });
/** 說過「在用」之後，主機記得多久。 */
const OURS_MS = 90_000;
const REFUSED = new Set(['both-changed', 'old-generation']);
const max = (...generations) => Math.max(0, ...generations.filter((one) => Number.isSafeInteger(one)));
const said = (error) => (error instanceof UserDataError ? no(error.code, error.message) : no('failed', `沒有做成（${error?.code ?? error?.name ?? '不明'}）`));
const isOff = (state) => state === 'off' || state === 'missing';

/** revokeHost 撤銷主機上欠著的，全部做到才是 true；revoked 記下這台電腦上的這幾台做到了。 */
export function createFlows({ store, host, local, backups, books, revokeHost, revoked, elapsed = () => performance.now(), progress = () => {}, settled = async () => {}, wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), booksMs = 150_000, askMs = 1500 }) {
  let doing;
  let running = Promise.resolve();
  /** 停了一邊之後、換好之前：做不成就把它開回去，回有沒有一邊是開著的。 */
  let undo;
  const back = async (answer) => {
    const on = undo ? await undo().catch(() => false) : true;
    undo = undefined;
    return on ? answer : bothOff(answer);
  };
  const bothOff = (answer) => ({ ...answer, error: `${answer.error}。${BOTH_OFF}`, bothOff: true });
  /** 正在做的帳務備份：要做別的就停下來。 */
  let backing;
  const YIELD = no('stopped', '先做別的，這次的帳務備份停下來了');
  const LATE = no('stopped', '太久沒做完，先停下來');
  const soon = async (asked, whole) => {
    if (whole) return asked;
    let timer;
    try { return await Promise.race([asked, new Promise((resolve) => { timer = setTimeout(resolve, askMs); })]); } finally { clearTimeout(timer); }
  };
  /** 做帳務的那一步，最多 ms；太久就停下來，回答是 LATE。 */
  const within = async (ms, work) => {
    const stop = new AbortController();
    const timer = setTimeout(() => { stop.abort(LATE); }, ms);
    try { return await work(stop.signal); } finally { clearTimeout(timer); }
  };
  /** 帳務可能要做好幾分鐘：這段時間 helper 照樣每 30 秒跟主機說這台電腦在用，不然主機等 90 秒會自己開。 */
  let talking = false;
  const talk = async (work) => {
    talking = true;
    try { return await work(); } finally { talking = false; }
  };
  let moved = false;
  const attempt = async (work) => {
    moved = false;
    try {
      await settled();
      return await work();
    } catch (error) {
      // 作業系統與 SQLite 的錯誤只說代碼：文字裡有路徑。
      return back(said(error));
    } finally {
      undo = undefined;
      doing = undefined;
      // 只清自己記的：上次換到一半留下來的，每天的備份不能把它清掉。
      if (moved) try { store.save({ moving: undefined }); } catch { /* 下次看到一邊開著就清掉 */ }
      progress(undefined);
    }
  };
  /** 一次一件：前一件還在做就不做；是自己在做的每日備份的話，等它做完，帳務的叫它停。 */
  const one = async (name, work) => {
    while (doing === 'back-up' || doing === 'back-up-books') {
      if (doing === 'back-up-books' && name.startsWith('back-up')) return no('busy', '正在備份，等它做完');
      backing?.abort(YIELD);
      await running;
    }
    if (doing) return no('busy', '上一件還在做，等它做完');
    doing = name;
    if (name === 'back-up-books') backing = new AbortController();
    running = attempt(work);
    return running;
  };
  const step = (text) => { progress(text); };
  /** 要開始停了：先記下來，面板做到一半被關掉時，下次開才說得出來。 */
  const moving = () => { store.save({ moving: doing }); moved = true; };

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
  const pcHolds = () => { const { pcGeneration, pcCounts, hostGeneration, newest } = store.data; return pcCounts && pcGeneration !== undefined && pcGeneration >= newest && pcGeneration > (hostGeneration ?? -1); };
  /** 電腦關著、但資料比主機聽過的新（主機那時候停電）：告訴它，它才不會用舊的開。 */
  const tellNewer = async ({ generation, newest }) => {
    if (pcCounted() <= max(generation, newest)) return true;
    return (await sayUse(false)).ok;
  };
  /** 說給主機聽的世代：和別台主機換來的不算數。 */
  const pcCounted = () => (store.data.pcCounts ? store.data.pcGeneration ?? 0 : 0);
  let usingAt = -Infinity;
  /** 跟主機說這台電腦在用、或停好了。 */
  const sayUse = async (using) => {
    // 說了但回答沒送到也算說過：不然會把自己當成另一台。
    if (using) usingAt = elapsed();
    const answer = await host().call('in-use', { using, generation: pcCounted() });
    if (!using && answer.ok) usingAt = -Infinity;
    return answer;
  };
  /** 主機說有人在用，又不是這台電腦說的：另一台電腦開著，不能搶過來。 */
  const others = (status) => status.inUse === true && elapsed() - usingAt > OURS_MS;
  const OTHERS = no('in-use', '另一台電腦正在用主機的資料：先在那一台換回主機。剛才是這一台在用的話，過 1 分半再試');

  /** 知道這台電腦的資料是第幾代了。 */
  const learn = (generation) => {
    const { unsure, pcCounts, newest } = store.data;
    store.save({ pcGeneration: generation, unsure: undefined, pcCounts: pcCounts || (unsure !== undefined && generation > unsure), newest: max(newest, generation) });
  };
  /** 上次放進這台電腦的那一步沒有回話：開主機之前先看清楚，不然主機會用舊的開。 */
  const settle = async () => {
    if (store.data.unsure === undefined) return { ok: true };
    const own = await local.elevate({ do: 'info' });
    if (!own.ok) return no(own.code, `上次換到一半，要先看這台電腦的資料是不是比較新：${own.error}`);
    if (own.result.pc) learn(own.result.pc.generation); else store.save({ unsure: undefined });
    return { ok: true };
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
  /** 換給主機一次都還沒換成：K 棒還是由這台電腦做。伺服器要開著；每次開都做，換成了才不做。 */
  const keepUploading = async () => { if (store.data.uploads) await local.notStandby(); };
  /** 開這台電腦的：先撤銷欠著的；服務在跑不算好了，等伺服器回應。 */
  const openPc = async () => {
    const { pc: revoke } = store.data.revoke;
    if (revoke.length) {
      const done = await local.elevate({ do: 'start', revoke });
      if (!done.ok) return done;
      if (!done.result.revoked) return no('not-revoked', '弄丟的裝置在這台電腦上還沒撤銷成，先不開：按開始再試一次');
      revoked(revoke);
    }
    if (!await local.start()) return no('not-started', '這台電腦的伺服器沒有開好：按開始再試一次');
    await keepUploading();
    return { ok: true, result: {} };
  };

  /** 把主機的帳務合進這台電腦（要開著）。連不到主機就用最近一份備份。沒有帳務是 undefined。 */
  const takeBooks = async (status, { same, signal } = {}) => {
    if (status && !status.accounting) { books.nothing('pc'); return undefined; }
    let file = books.files.list('host')[0]?.file;
    if (!status && !file) return undefined;
    step('books');
    if (status) {
      const got = await books.fromHost(signal);
      // 主機沒記下來也沒關係：檔拿到、核對過了。
      file = got.ok ? got.result.file : got.kept;
      if (!file) return books.failed('pc', got);
    }
    const seen = await books.look();
    return books.toPc(file, { same, whole: seen?.has === false, signal });
  };
  /**
   * 把這台電腦的帳務合進主機（要先停著）。伺服器關著、又可能有還沒放進去的：開一下拿完再關，那時主機已經停了。
   * 沒有東西要放是 undefined。asked：剛才問過這台電腦的帳務了。
   */
  const giveBooks = async (status, { same, signal, asked } = {}) => {
    const on = !isOff(await local.state());
    if (!on && !store.data.books.fresh) { books.nothing('host'); return undefined; }
    if (store.data.books.pc) step('books');
    let got;
    try {
      if (!on) { const opened = await openPc(); if (!opened.ok) return books.failed('host', opened); }
      got = await books.fromPc(signal, asked);
      // 不管怎麼了都關回去：留著開的話主機就不能開。
    } finally { if (!on) await local.stop(); }
    if (!got) { books.nothing('host'); return undefined; }
    if (!got.ok) return books.failed('host', got);
    step('books');
    return books.toHost(got.result.file, { same, whole: !status.accounting, signal });
  };
  /** 把以前的備份放進一邊，一份一份來；有一份沒合成就停。 */
  const putBack = async (to, from, list, { same, whole, signal }) => {
    let merged;
    for (const file of list) {
      merged = await (to === 'pc' ? books.toPc : books.toHost)(file, { same, whole: whole && !merged, from, signal });
      if (!merged.result.done) break;
    }
    return merged;
  };
  /** 不讓帳務的錯擋住切換。 */
  const quietly = async (to, work, { ms = booksMs, from } = {}) => { try { return (await within(ms, work))?.result; } catch (error) { return books.failed(to, said(error), from).result; } };

  /** 換到這台電腦。choice：'host' 留主機（備份）的、'pc' 留這台電腦的。 */
  const takeOver = ({ sure = false, choice } = {}) => one('take-over', async () => {
    const state = await local.state();
    if (state === 'missing') return no('no-service', '這台電腦還沒有裝 iStock 的服務');
    if (state !== 'off') return no('pc-on', '這台電腦的伺服器已經開著，或正要開');
    step('ask-host');
    const asked = await ask();
    let file;
    /** 主機連得到，但從來沒有資料。 */
    let empty = false;
    if (asked.ok) {
      if (isTrial(asked.result)) return TRIAL;
      if (others(asked.result)) return OTHERS;
      moving();
      // 那一步沒有回話時，資料可能已經換過來、這台電腦也可能開了：主機不能用舊的開回去。
      // 主機本來就沒開的話沒有東西要開回去，兩邊都關著要說。
      const wasOn = asked.result.want === 'on';
      undo = async () => !isOff(await local.state()) || (wasOn && store.data.unsure === undefined && !pcHolds() && (await openHost()).ok);
      step('stop-host');
      const stopped = await host().call('standby');
      if (!stopped.ok) return back(stopped);
      step('pack');
      const pulled = await pull(choice === 'pc');
      if (!pulled.ok && pulled.code !== 'no-data') return back(pulled);
      file = pulled.ok ? pulled.result.file : undefined;
      empty = !pulled.ok;
    } else {
      const latest = backups.latest();
      // 主機可能只是連不到、其實還開著：兩份同時登入券商會互相踢掉。
      if (!sure) return no(asked.code, asked.error, { backup: latest ? { at: latest.at, from: latest.from, info: latest.info } : null });
      file = latest?.file;
      moving();
      undo = async () => !isOff(await local.state());
    }
    step('put');
    const known = { newest: store.data.newest, revoke: store.data.revoke.pc };
    // 沒有東西可以放：就用這台電腦原本的。留主機的時，電腦那一份先存下來。
    const left = choice === 'host' ? backups.part() : undefined;
    // 面板在這一步被關掉、或它沒有回話時，之後才知道要先看清楚。上一次就不確定的還是照那一次的。
    const before = store.data.unsure;
    store.save({ unsure: before ?? known.newest });
    const done = await local.elevate(file && choice !== 'pc' ? { do: 'take', file, discard: choice === 'host', left, ...known } : { do: 'keep', ...known });
    if (!done.ok) {
      if (done.code !== 'no-answer') {
        // 說了沒做的，回到這一次之前知道的；做到一半出錯的可能已經放好了，看電腦現在是第幾代。
        if (REFUSED.has(done.code) || !done.pc) store.save({ unsure: before });
        if (done.pc && store.data.unsure !== undefined) learn(done.pc.generation);
      }
      if (left) backups.drop(left);
      return back(REFUSED.has(done.code) ? no(done.code, done.error, { compare: { host: done.package, pc: done.pc } }) : done);
    }
    undo = undefined;
    const { generation } = done.result;
    store.save({ pcGeneration: generation, pcCounts: true, unsure: undefined, newest: max(store.data.newest, generation), ...(empty && !done.result.standby ? { uploads: true } : {}) });
    if (done.result.revoked) revoked(known.revoke);
    if (asked.ok) await sayUse(true);
    // 已經換過來了：備份沒放好也不能說成沒換成。
    let kept = true;
    if (left && done.result.left) try { backups.keep(left, 'pc', true); } catch { kept = false; }
    if (!done.result.revoked) return bothOff(no('not-revoked', '資料換過來了，但弄丟的裝置還沒撤銷成，先不開：按開始再試一次'));
    step('start-pc');
    if (!await local.start()) return bothOff(no('not-started', '資料換過來了，但這台電腦的伺服器沒有開好：按開始再試一次'));
    await keepUploading();
    const merged = await talk(() => quietly('pc', (signal) => takeBooks(asked.ok ? asked.result : undefined, { signal })));
    return { ok: true, result: { generation, ...(kept ? {} : { kept }), ...(merged ? { books: merged } : {}) } };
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
    if (!wasOn && others(asked.result)) return OTHERS;
    if (!wasOn && asked.result.want === 'on' && !pcHolds()) return no('host-on', '主機本來就開著，用的也是最新的資料');
    // 主機可能不知道這台電腦在用而開著，用的是舊的：停了就不開回去，沒做成時說兩邊都關著。
    moving();
    if (!wasOn) undo = async () => false;
    step('stop-host');
    // 主機停下來要一會兒，同時問這台電腦有沒有帳務；一直都沒有帳務的人最多多等 askMs。
    const seen = wasOn ? soon(books.look().catch(() => undefined), store.data.books.pc) : undefined;
    const stopped = await host().call('standby');
    if (!stopped.ok) return back(stopped);
    // 留電腦的時，主機那一份也要在使用者手上。
    if (choice === 'pc') {
      step('pack');
      const pulled = await pull(true);
      if (!pulled.ok && pulled.code !== 'no-data') return back(pulled);
    }
    const merged = await talk(() => quietly('host', (signal) => giveBooks(asked.result, { signal, asked: seen })));
    step('stop-pc');
    if (wasOn) undo = async () => !isOff(await local.state()) || (await openPc()).ok;
    // 那一步沒有回話時，之後問到的已經是備援：先記下來。
    if (wasOn && await local.standby() === false) store.save({ uploads: true });
    const part = backups.part();
    const packed = await local.elevate({ do: 'give', file: part });
    if (!packed.ok) { backups.drop(part); return back(packed); }
    if (!packed.result.standby) store.save({ uploads: true });
    const { file, info } = backups.keep(part, 'pc', choice === 'host');
    store.save({ pcGeneration: info.generation, pcCounts: true, unsure: undefined, newest: max(store.data.newest, info.generation) });
    // 說停好了，主機才肯換資料；做帳務時說的「在用」要先說完，晚到會把這一句蓋掉。
    await settled();
    const told = await sayUse(false);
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
    // 現在用主機的：之前沒合進這台電腦的，下次換過來時會再合。
    if (store.data.books.todo?.to === 'pc') books.note({ todo: undefined });
    store.save({ uploads: false, hostGeneration: put.result.generation, newest: max(store.data.newest, put.result.generation) });
    step('start-host');
    const started = await openHost().catch(said);
    if (!started.ok) return bothOff(no('not-started', `資料換過去了，但主機沒有開：${started.error}`));
    if (!await untilRunning()) return bothOff(no('not-started', '資料換過去了，主機還沒開好，過幾分鐘再看'));
    // 主機壞掉時才有這一代的可以用。沒做成不算換回失敗，每天的備份會再做。
    await pull().catch(() => {});
    return { ok: true, result: { generation: put.result.generation, ...(merged ? { books: merged } : {}) } };
  });

  /** 開這台電腦的：最新的資料在這一台才行，不然要先接手。主機只是試跑時照平常開。 */
  const startPc = ({ sure = false } = {}) => one('start-pc', async () => {
    step('ask-host');
    const asked = await ask();
    if (!store.data.trial) {
      if (!pcHolds()) return no('take-over-first', '主機的資料比較新，或還沒換過來：到「這台電腦」那一頁換過來');
      if (!asked.ok && !sure) return asked;
      if (asked.ok) {
        if (others(asked.result)) return OTHERS;
        moving();
        step('stop-host');
        const told = await sayUse(true);
        // 沒有回話：主機可能已經停了。
        if (!told.ok) return told.code === 'unreachable' ? bothOff(told) : told;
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
    if (asked.ok && !isTrial(asked.result)) await sayUse(false);
    return { ok: true, result: {} };
  });

  /** 開主機的：這台電腦開著、或它的資料比較新時不開。 */
  const startHost = () => one('start-host', async () => {
    const asked = await ask();
    if (!asked.ok) return asked;
    if (!isTrial(asked.result)) {
      const here = await local.state();
      if (!isOff(here)) return no('pc-on', '這台電腦的伺服器開著：在「這台電腦」那一頁按「換回主機」');
      const sure = await settle();
      if (!sure.ok) return sure;
      if (pcHolds() && here === 'missing') return no('pc-gone', '最新的資料在這台電腦，但它的 iStock 服務不見了：裝回來再換回去；拿不回來的話，在主機的終端機用 ./istock use-this-data');
      if (pcHolds()) return no('hand-back-first', '這台電腦的資料比較新：按「放進主機並開始」');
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
    if (own.result.pc) learn(own.result.pc.generation);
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

  /** 每天一次的帳務備份：用哪一邊就備份哪一邊的。 */
  const backUpBooks = () => one('back-up-books', async () => {
    const { signal } = backing;
    return talk(async () => {
      if (pcHolds()) return await books.fromPc(signal) ?? no('no-data', '這台電腦還沒有帳務');
      const asked = await ask();
      if (!asked.ok) return asked;
      if (isTrial(asked.result)) return TRIAL;
      return books.fromHost(signal);
    });
  });

  /** 之前沒合成的再做一次，或把以前的備份放進去。from：'held' 是收起來的那幾份、'backup' 是最近一份。放進主機時它會停一兩分鐘。
   *  使用者自己按的，比換的途中多等一些。 */
  const mergeBooks = ({ to, same, from }) => one(`books-${to}`, async () => {
    const pick = () => (from === 'held' ? books.files.heldTops(to) : books.files.list('host').slice(0, 1).map(({ file }) => file));
    if (from !== undefined && !(['held', 'backup'].includes(from) && pick().length)) {
      books.nothing(to, from);
      return no('no-data', '找不到那一份備份');
    }
    step('ask-host');
    const asked = await ask();
    if (asked.ok && isTrial(asked.result)) return TRIAL;
    const merge = async (status, work) => {
      const merged = await quietly(to, (signal) => (from ? putBack(to, from, pick(), { same, whole: to === 'host' && !status.accounting, signal }) : work(signal)), { ms: booksMs * 4, from });
      if (from === 'held' && merged?.done) books.files.release(to);
      // 放好的是以前的備份：這台電腦自己的還沒合進主機的話，接著提。
      if (from && to === 'host' && merged?.done && !store.data.books.todo && store.data.books.fresh && !pcHolds()) books.failed('host', no('left', '這台電腦還有沒放進主機的帳務'));
      return { ok: true, result: merged ?? null };
    };
    if (to === 'pc') {
      if (await local.state() !== 'running') return no('pc-off', '這台電腦的伺服器要開著才合得進來');
      const status = asked.ok ? asked.result : undefined;
      return talk(() => merge(status, (signal) => takeBooks(status, { same, signal })));
    }
    if (!asked.ok) return asked;
    if (others(asked.result)) return OTHERS;
    const wasOn = asked.result.want === 'on';
    // 不管合成了沒，主機原本開著就開回去；為了拿帳務開的這台電腦停不下來的話不開，兩份不能同時登入券商。
    const reopen = async () => (isOff(await local.state()) ? openHost() : no('pc-on', '這台電腦的伺服器停不下來'));
    if (wasOn) { moving(); undo = async () => !isOff(await local.state()) || (await openHost()).ok; step('stop-host'); }
    // 早就關著的不改成待命。
    const stopped = wasOn || asked.result.server !== 'off' ? await host().call('standby') : { ok: true };
    if (!stopped.ok) return back(stopped);
    const work = () => merge(asked.result, (signal) => giveBooks(asked.result, { same, signal }));
    // 主機等一下要開回去的不說在用：說了它 90 秒內不肯開。
    const answer = await (wasOn ? work() : talk(work));
    undo = undefined;
    if (!wasOn) {
      // 剛才為了拿帳務開過這台電腦、說過在用：停好了要說，不然主機 90 秒內不肯開。
      await settled();
      if (isOff(await local.state())) await sayUse(false);
      return answer;
    }
    step('start-host');
    const started = await reopen().catch(said);
    if (started.code === 'pc-on') return no('pc-on', '帳務處理好了，但這台電腦的伺服器停不下來，所以主機先不開：先把這台電腦停掉，再開主機');
    if (!started.ok) return bothOff(no('not-started', `帳務處理好了，但主機沒有開：${started.error}`));
    return answer;
  });

  return { one, backUpBooks, mergeBooks, takeOver, handBack, startPc, stopPc, startHost, compare, backUp, plain, ask, isTrial, pcHolds, tellNewer, sayUse, get doing() { return doing; }, get talking() { return talking; } };
}
