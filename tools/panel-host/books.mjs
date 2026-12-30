// 帳務檔的備份與兩邊合併（docs/tasks/linux-host.md 3.4〈備份〉、3.5；指令見 docs/tasks/results/accounting.md〈給控制面板的用法〉）。
// - 經過的檔都用這台電腦的備份鑰匙加密。鑰匙要用時才從這個帳號的保管處讀出來帶過去，不存在別處、不進檔名、命令列、記錄與錯誤訊息。
// - 使用者說收好了復原碼才開始備份：電腦壞了要靠它打開。
// - 一份備份要真的打開核對過才算（local.checkBooks），主機也記下來了，才刪舊的；主機、電腦各留 3 份。
//   上一份有的這一份沒有（主機改用過舊的檔，或刪掉重來；上一份打不開就只比查詢次數與使用者自己寫的筆數）：之前的先全部改名 held-… 收起來、不刪，才放新的；使用者說了才接著輪替。
//   每少一次是一批，檔名記著是哪一批。
// - 兩邊合併不看誰新：帳務只會增加。來源的每一次查詢在目的地都找得到（checked.missing 是 0）才算搬成。
// - 每一步都收 signal：使用者要做別的、或太久了就停下來，不擋看盤。沒做完的等於沒做，之後再做一次結果一樣。
// 檔名：[held-<哪一批>-]<host|pc>-n<查詢次數>[-m<自己寫的幾筆>]-<時間>.sealed；沒有自己寫的就不寫 -m，和以前一樣。
// 沒有 -m 這一段的舊面板認不得有它的檔：不會刪、也不會用，更新回來再處理。不跟著主機分開放：換一台主機時要把它們放進去。
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SEALED_MAX } from '../../apps/server/src/accounting/files.ts';
import { CUT } from './ui-text.mjs';

export const KEEP = 3;
const NAME = /^(?:held-(\d{13})-)?(host|pc)-n(\d{1,9})(?:-m(\d{1,9}))?-(\d{13})\.sealed$/;
const nameOf = ({ from, fetches, marks, at }) => `${from}-n${fetches}${marks ? `-m${marks}` : ''}-${at}.sealed`;

const no = (code, error, more) => ({ ok: false, code, error, ...more });
const yes = (result = null) => ({ ok: true, result });
const WHERE = { host: '主機', pc: '這台電腦' };
/** 那個檔是比較新的版本做的：收的那一台太舊，不是檔壞了。 */
const older = (answer, side) => (!answer.ok && answer.code === 'tooNew' ? { ...answer, error: `這份帳務是比較新的版本做的，沒有動。先更新${WHERE[side]}` } : answer);

/** 備份的檔。 */
export function createBookFiles(folder, now = Date.now) {
  const names = () => { try { return readdirSync(folder); } catch { return []; } };
  // 上次做到一半的，連同做的那個程式留下的 .part。
  for (const name of names()) if (name.startsWith('part-')) try { rmSync(join(folder, name), { force: true }); } catch { /* 下次再清 */ }
  let parts = 0;
  const all = () => names().flatMap((name) => {
    const found = NAME.exec(name);
    return found ? [{ held: found[1] !== undefined, batch: found[1], from: found[2], fetches: Number(found[3]), marks: Number(found[4] ?? 0), at: Number(found[5]), file: join(folder, name) }] : [];
    // 時間在未來的是時鐘曾經跑掉時存的：排最後，不當成最新的。
  }).sort((a, b) => Number(a.at > now()) - Number(b.at > now()) || b.at - a.at);
  const list = (from, held = false) => all().filter((one) => one.from === from && one.held === held);
  const drop = (file) => { for (const path of [file, `${file}.part`]) rmSync(path, { force: true }); };
  return {
    all, list,
    part() { mkdirSync(folder, { recursive: true }); return join(folder, `part-${++parts}.sealed`); },
    drop,
    /** 核對過的才放進來。prune 不是 true（主機沒記下來）時不刪舊的。回 { file, fewer }。 */
    keep(part, from, { fetches, marks = 0, lost = 0 }, prune) {
      const before = list(from);
      const fewer = before.length > 0 && (lost > 0 || fetches < before[0].fetches || marks < before[0].marks);
      // 先收好舊的才放新的：收到一半失敗或被關掉，下次最新的還是舊的，看得出變少、接著收。
      let at = now();
      if (fewer) for (const old of before) renameSync(old.file, join(folder, `held-${at}-${nameOf(old)}`));
      const named = () => join(folder, nameOf({ from, fetches, marks, at }));
      while (existsSync(named())) at++;
      const file = named();
      renameSync(part, file);
      if (!fewer && prune) for (const old of list(from).filter((one) => one.file !== file).slice(KEEP - 1)) rmSync(old.file, { force: true });
      return { file, fewer };
    },
    /** 要把收起來的合併回去得放哪幾份：變少過幾次就有幾批，每一批最後的那一份有那一批的全部。 */
    heldTops(from) { const held = list(from, true); return held.filter((one, i) => held.findIndex(({ batch }) => batch === one.batch) === i).map(({ file }) => file).reverse(); },
    /** 收起來的放回去，照平常輪替。 */
    release(from) { for (const old of list(from, true)) renameSync(old.file, join(folder, nameOf(old))); },
    /** 全部刪掉；回還剩幾份。 */
    clear() { for (const { file } of all()) try { rmSync(file, { force: true }); } catch { /* 下面會算 */ } return all().length; },
  };
}

export function createBooks({ store, host, local, files, wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) }) {
  /** 合併的結果記過幾次：問到一半時記過的，那次問到的不算。 */
  let settles = 0;
  const save = (change) => { store.save({ books: { ...store.data.books, ...change } }); };
  /** 存不進去就先記在記憶體裡：看一眼不能因為這樣失敗。 */
  const note = (change) => { if (Object.keys(change).some((name) => store.data.books[name] !== change[name])) store.note({ books: { ...store.data.books, ...change } }); };

  /** 可以用的備份鑰匙：使用者說過收好了復原碼的那一把。 */
  const key = async () => {
    if (!store.data.books.code) return no('no-code', '還沒收好復原碼');
    const got = await local.backupKey();
    if (!got.ok) { if (got.code === 'no-key') save({ code: undefined }); return got.code === 'no-key' ? no('no-code', '這台電腦的備份鑰匙不見了，要重新收一次復原碼') : got; }
    if (got.result.id === store.data.books.code) return got;
    save({ code: undefined });
    return no('no-code', '備份的鑰匙換過了，要重新收一次復原碼');
  };

  /** 核對過才放進備份。told（主機記下來）沒做成：這一份照樣留著、不刪舊的，回它的原因與留在哪裡（kept）。 */
  const accept = async (part, from, secret, signal, told = async () => yes()) => {
    const checked = older(await local.checkBooks(part, secret, files.list(from)[0]?.file, signal), 'pc');
    if (!checked.ok) { files.drop(part); return checked; }
    const answer = await told();
    const kept = files.keep(part, from, checked.result, answer.ok);
    return answer.ok ? yes(kept) : { ...answer, kept: kept.file };
  };

  /** 從主機拿一份、核對過、存進備份。 */
  const fromHost = async (signal) => {
    const got = await key();
    if (!got.ok) return got;
    const part = files.part();
    const answer = await host().download('accounting-backup', { key: got.result.key }, part, SEALED_MAX, { signal });
    if (!answer.ok) { files.drop(part); return answer; }
    return accept(part, 'host', got.result.key, signal, () => host().call('accounting-backup-done', {}, { signal }));
  };
  /** 這台電腦的伺服器開著時：有沒有帳務、要不要確認帳戶。問不到是 undefined。 */
  const look = async () => {
    const at = settles;
    const seen = await local.books();
    if (!seen) return undefined;
    note({ pc: seen.has, fresh: seen.has, ...(at !== settles || store.data.books.confirm.pc === seen.confirm ? {} : { confirm: { ...store.data.books.confirm, pc: seen.confirm } }) });
    return seen;
  };
  /** 這台電腦的伺服器正在查帳務（或上一次停下來的還沒做完）：等一下再試，最多 20 秒。 */
  const patient = async (work, signal) => {
    for (let i = 0; ; i++) {
      const answer = await work();
      if (answer.ok || i === 20 || signal?.aborted || !answer.error.includes('等它跑完再試')) return answer;
      await wait(1000);
    }
  };
  /** 這台電腦的做一份、核對過、存進備份；伺服器要開著。沒有帳務是 undefined。asked：剛才問過了（look 的結果）。 */
  const fromPc = async (signal, asked = look()) => {
    const seen = await asked;
    // 一直都沒有帳務的，問不到就當成沒有：不留一個他看不懂的待辦。
    if (!seen) return store.data.books.pc ? no('pc-off', '問不到這台電腦的帳務：伺服器還沒開好') : undefined;
    if (!seen.has) return undefined;
    const got = await key();
    if (!got.ok) return got;
    const part = files.part();
    const made = await patient(() => local.sealBooks(part, got.result.key, signal), signal);
    if (!made.ok) { files.drop(part); return made; }
    return accept(part, 'pc', got.result.key, signal);
  };

  /**
   * 合併的結果：還沒合成的記成待辦，回 { ok: true, result: { to, done, fetches, restored } }。
   * whole：那一邊本來沒有，要一模一樣。from：放的是以前的備份（'held'、'backup'），不是另一邊現在的那一份；再試一次要放同樣的。
   */
  const settle = (to, given, { whole, from } = {}) => {
    const answer = older(given, to);
    settles++;
    const { confirm, todo } = store.data.books;
    const { result } = answer;
    const failed = !answer.ok ? { code: answer.code, error: answer.error }
      : result && 'ask' in result ? { code: 'ask', error: '看不出兩邊是不是同一個帳戶', ask: result.ask.map(({ account, same, differ }) => ({ account, same, differ })) }
      : result?.checked?.missing !== 0 ? { code: 'missing', error: `核對時有 ${result?.checked?.missing ?? '幾'} 筆資料沒有找到，不算搬成` }
      : whole && result.checked.same !== true ? { code: 'missing', error: '搬過去的和原本的不完全一樣，不算搬成' } : undefined;
    // 改用過前一晚的只說一次：這次沒合成的話記著，合成時一起說。
    const restored = (answer.ok && result?.restored) || (todo?.to === to && todo.restored) || undefined;
    // 放以前的備份，不代表另一邊現在的那一份也合好了。
    const cleared = todo?.to === to && (!from || todo.from === from) ? undefined : todo;
    note({
      todo: failed ? { to, ...failed, ...(from ? { from } : {}), ...(restored ? { restored } : {}) } : cleared,
      // 還要不要確認帳戶看它說的，不看這次加了幾筆：上次做好了、回答沒送到，這次就是 0 筆。
      ...(answer.ok && Array.isArray(result?.confirm) ? { confirm: { ...confirm, [to]: result.confirm.length > 0 } } : {}),
      ...(failed ? {} : to === 'pc' ? { pc: true } : from ? {} : { fresh: false }),
    });
    return yes({ to, done: !failed, fetches: (answer.ok && result?.fetches) || 0, ...(restored ? { restored } : {}) });
  };
  /** 放進主機；主機的伺服器要停著。 */
  const toHost = async (file, { same = [], whole, from, signal } = {}) => {
    const got = await key();
    if (!got.ok) return settle('host', got, { from });
    const put = await host().upload('accounting-put', file, { signal });
    return settle('host', put.ok ? await host().call('accounting-merge', { key: got.result.key, same }, { signal }) : put, { whole, from });
  };
  /** 放進這台電腦；伺服器要開著。 */
  const toPc = async (file, { same = [], whole, from, signal } = {}) => {
    const got = await key();
    return settle('pc', got.ok ? await patient(() => local.mergeBooks(file, got.result.key, same, signal), signal) : got, { whole, from });
  };

  return {
    look, fromHost, fromPc, toHost, toPc, save, note, files,
    /** 沒拿到檔也記成待辦。 */
    failed: (to, answer, from) => settle(to, answer, { from }),
    /** 沒有東西可以合了（另一邊沒有帳務、那幾份備份用不到了）：待辦收掉。 */
    nothing(to, from) { const { todo } = store.data.books; if (todo?.to === to && todo.from === from) note({ todo: undefined }); },
    /** 使用者說不要合併了：兩邊都不動。做到一半停下來的，那一邊可能要先確認帳戶才會再收集，接著提。 */
    skip(to) {
      const { todo, confirm } = store.data.books;
      if (todo?.to === to) note({ todo: undefined, ...(CUT.has(todo.code) ? { confirm: { ...confirm, [to]: true } } : {}) });
    },
    /** 復原碼給使用者看；還沒有鑰匙就做一把。 */
    async code() {
      const got = await local.backupKey(true);
      return got.ok ? yes({ code: got.result.code, id: got.result.id, kept: got.result.id === store.data.books.code }) : got;
    },
    /** 使用者說收好了：要是剛才看的那一把。 */
    async kept(id) {
      const got = await local.backupKey();
      if (!got.ok) return got;
      if (got.result.id !== id) return no('changed', '備份的鑰匙剛才換過了：再看一次復原碼');
      save({ code: id });
      return yes();
    },
  };
}
