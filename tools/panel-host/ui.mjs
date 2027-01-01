// 控制面板在「連接過主機」之後畫什麼、按了做什麼（docs/tasks/linux-host.md 3.4；畫面是使用者選的「上面兩個分頁」）。
// 字、顏色、按鈕、要不要先確認都在這裡決定，PowerShell 那一邊（installer/istock-panel-host.ps1）只照著畫，所以每一句都測得到。
// - view()：兩個分頁各自的樣子。每一頁只管那一台；圓點旁的小字讓人不切過去也知道另一台怎麼了。
// - 帳務（s.books）：沒有收集帳務的人是 null，任何一頁都不提。
// - press(act, args)：按了一個鈕。回 { page }（換一頁）、{ page: null }（回主畫面）或 { note }（留在原頁，說一句話）。
//   要好幾分鐘的（換過來、換回）先回主畫面，做完的結果留在那一台的分頁上，按「知道了」才收掉。
// 同時只會有一台在跑：在關著的那一頁按大開關是「換過來」，先說會停掉另一台、手機要換網址，再確認。
import { inTradingHours } from '../update-server.mjs';
import { bookPages, bookRows } from './ui-books.mjs';
import { pages } from './ui-pages.mjs';
import { BOTH_OFF, CUT, day, moment } from './ui-text.mjs';

/** 按鈕開得到的頁。 */
const OPEN = ['more', 'connect', 'disconnect', 'kbars', 'support', 'keys'];
const WHO = { host: '主機', pc: '這台電腦' };
const RECENT_MS = 10 * 60_000;

const card = (tone, title, text, button) => ({ kind: 'card', tone, title, text, button });
const button = (text, act, args) => ({ text, act, args });
const go = (text, act, args) => ({ kind: 'go', ...button(text, act, args) });
const alt = (text, act, args) => ({ kind: 'alt', ...button(text, act, args) });

const STEPS = {
  'take-over': [['stop-host', '主機停下來待命'], ['pack', '拿主機的自選股、畫線、提醒和設定'], ['put', '放進這台電腦'], ['start-pc', '這台電腦開始'], ['books', '合併帳務']],
  'hand-back': [['stop-host', '主機停下來待命'], ['pack', '先備份主機原本的'], ['books', '合併帳務'], ['stop-pc', '停掉這台電腦的，打包資料'], ['put', '放進主機'], ['start-host', '主機開始']],
};
const DOING = {
  'take-over': '正在換到這台電腦', 'hand-back': '正在換回主機', 'start-pc': '正在開這台電腦的', 'stop-pc': '正在關這台電腦的',
  'start-host': '正在開主機', stop: '正在關主機', compare: '正在看兩邊的資料', update: '正在請主機更新', connect: '正在連接主機', disconnect: '正在中斷連接', 'books-host': '正在把帳務放進主機', 'books-pc': '正在把帳務放進這台電腦',
};
const steps = (list, now) => { const at = list.findIndex(([id]) => id === now); return { kind: 'steps', items: list.map(([, text], i) => ({ text, state: i < at ? 'ok' : i === at ? 'now' : '' })) }; };

/** 換版時主機會斷開一下（管家要重開）：這段時間連不到不算壞了。 */
const SWAP_MS = 5 * 60_000;
/** 主機正在更新時做到哪：管家說的是「下載 abc1234」這種字。 */
const UPDATE = [['下載', '下載新版'], ['安裝', '安裝'], ['換成', '換成新版（斷一兩分鐘）'], ['確認', '確認開得好']];

/** helper 是 helper.mjs 的 { state, run }；dayOf 把版本換成日期；note 說畫面要重畫了。 */
export function createUi({ state, run, dayOf = () => undefined, changed = () => {}, ack, now = Date.now, soon = () => new Promise((resolve) => { setTimeout(resolve, 1500).unref(); }) }) {
  /** 上一件做完要說的，記在那一台的分頁上：{ side, tone, title, text, button }。 */
  let said;
  const say = (side, answer) => { said = answer && { side, ...answer }; changed(); };
  /** 上次看到主機在換版是什麼時候：換的那一下連不到，不是壞了。 */
  let updatingAt = -Infinity;
  // 換版時只有 iStock 那個容器重開，Tailscale 照樣開著：回的是 502（not-ready），不是連不到。
  const swapping = (s) => ['unreachable', 'not-ready'].includes(s.error?.code) && now() - updatingAt < SWAP_MS;

  /** 主機更新沒成功：換回上一版的，或根本沒換成的。看過（知道了）就不再提。 */
  const updateFailed = (host) => {
    if (!host) return undefined;
    const id = host.failed ? `failed:${host.failed}` : host.lastUpdate?.error ? `error:${host.lastUpdate.at}` : undefined;
    if (!id || id === ack.get()) return undefined;
    return host.failed ? { id, title: '更新沒成功，已經換回上一版', text: `${host.failedWhy ? `${host.failedWhy}。` : ''}可以晚點再試一次。` } : { id, title: '更新沒成功，還是原來的版本', text: `${host.lastUpdate.error}。可以晚點再試一次。` };
  };

  const trading = () => (inTradingHours(new Date(now())) ? '現在是盤中。' : '');
  const pcOn = (s) => s.pc === 'running' || s.pc === 'starting';

  /** 主機那一頁。 */
  const hostTab = (s) => {
    const { host } = s;
    const failed = updateFailed(host);
    const blocks = [];
    const base = { blocks, update: false, devices: true, version: !host ? '' : dayOf(host.version) ? `主機 ${dayOf(host.version)} 版` : '主機的版本這台電腦還沒有' };
    if (host) {
      if (host.problem) blocks.push(card('red', '主機要處理', host.problem));
      if (failed) blocks.push(card('red', failed.title, failed.text, button('知道了', 'ack', { id: failed.id })));
      if (s.versions === 'pc-old') blocks.push(card('gold', '主機已經是新版', '這台電腦也更新一下：版本差太多時，備援會讀不懂主機的資料。', button('更新電腦', 'local:update')));
      if (s.versions === 'host-old' && !host.updating) blocks.push(card('', '主機可以更新', '這台電腦已經是比較新的版本。', button('更新主機', 'update')));
      if (host.supportEndsSoon) blocks.push(card('gold', '主機的系統快沒有安全更新了', `${host.supportEnds} 之後不再更新，要在那之前換主機或升級。`));
      if (s.backup.late) blocks.push(card('gold', s.backup.at ? `備份停在 ${day(s.backup.at, now())}` : '還沒有備份過', '主機壞掉時只找得回那時候的資料。', button('現在備份', 'back-up')));
    }
    if (!host) {
      if (!s.error) return { ...base, look: 'Off', dot: '', tag: '', big: '正在連主機', hint: '' };
      const lost = s.error.code === 'key-lost' || s.error.code === 'bad-key' || s.error.code === 'wrong-host';
      const away = s.error.code === 'unreachable';
      if (swapping(s)) return { ...base, look: 'Busy', dot: 'gold', tag: '更新中', big: '正在更新主機', hint: '正在換成新版，斷一兩分鐘是正常的。\n好了會自己連上。' };
      const seen = s.seenAt ? `最後連上 ${moment(s.seenAt, now())}` : '';
      if (lost) blocks.push(go('重新連接', 'open', { page: 'connect' }));
      else if (!s.trial && !pcOn(s)) blocks.push(go('先用這台電腦', 'take-over'));
      blocks.push(alt('再試一次', 'look'));
      if (s.backup.at && !s.trial) blocks.push({ kind: 'small', text: `最近的備份：${moment(s.backup.at, now())}` });
      return { ...base, look: 'Missing', dot: 'red', tag: '連不到', big: '連不到主機', hint: [seen, away ? '可能是主機沒電、沒有網路，\n或這台電腦的 Tailscale 沒開。' : s.error.text].filter(Boolean).join('\n') };
    }
    const alert = host.problem || failed ? { dot: 'red', tag: failed ? '更新失敗' : '要處理' } : {};
    const known = { ...base, update: !host.updating && !s.doing };
    // 剛換的那一版還沒確認時使用者自己關掉了：不算在更新，不然沒有鈕可以再開。
    if (host.updating || (host.unproven && host.want === 'on')) {
      const word = host.updating ?? '確認';
      const at = UPDATE.find(([start]) => word.startsWith(start));
      if (at) blocks.unshift(steps(UPDATE, at[0]));
      return { ...known, look: 'Busy', dot: 'gold', tag: '更新中', big: '正在更新主機', hint: at ? (at[0] === '換成' || at[0] === '確認' ? '' : '行情照常，換版時才會斷一兩分鐘') : word, update: false, ...(host.unproven && !host.updating ? { power: { act: 'stop-host', tip: '關掉主機' } } : {}) };
    }
    if (!host.ready) return { ...known, look: 'Busy', dot: 'gold', tag: '準備中', big: '主機還在準備', hint: '第一次安裝或還原資料要好幾分鐘', update: false, ...alert };
    const last = host.lastUpdate;
    const fresh = last && !last.error && now() - last.at < RECENT_MS ? (last.to ? '剛更新成新版' : '已經是最新版') : '';
    const hint = (text) => [text, fresh].filter(Boolean).join('\n');
    switch (host.server) {
      case 'running': return { ...known, look: 'On', dot: 'green', tag: '開著', big: '主機開著', hint: hint('按中間的鈕關閉'), power: { act: 'stop-host', tip: '關掉主機' }, ...alert };
      case 'starting': return { ...known, look: 'Busy', dot: 'gold', tag: '啟動中', big: '主機啟動中', hint: hint(''), ...alert };
      case 'stopping': return { ...known, look: 'Busy', dot: 'gold', tag: '關閉中', big: '主機關閉中', hint: '', ...alert };
      case 'waiting': return { ...known, look: 'Busy', dot: 'gold', tag: '等待中', big: '主機等一下再開', hint: '伺服器開了又關，過一陣子會自己再試', power: { act: 'stop-host', tip: '關掉主機，不再試' }, ...alert };
      default:
    }
    if (host.want === 'on' && host.hold) {
      return { ...known, look: 'Busy', dot: 'gold', tag: '等待中', big: '主機等一下再開', hint: host.hold === 'clock' ? '主機的時鐘還沒校正好，準了就自己開' : '剛開機，先等 1 分半確定這台電腦沒有在用', ...alert };
    }
    const idle = host.want === 'standby' ? { look: 'Wait', dot: 'gold', tag: '待命', big: '主機待命中' } : { look: 'Off', dot: '', tag: '關著', big: '主機關著' };
    if (!s.trial && pcOn(s)) return { ...known, ...idle, hint: hint('現在用的是這台電腦。\n按中間的鈕換回主機。'), power: { act: 'ask-hand-back', tip: '換回主機' }, ...alert };
    if (!s.trial && s.holder === 'pc') {
      if (s.pc === 'missing') {
        blocks.unshift(card('red', '最新的資料拿不到', '它在這台電腦，但 iStock 的服務不見了：先裝回來。拿不回來的話，在主機的終端機輸入下面這一行，用主機自己的。'), { kind: 'code', text: './istock use-this-data' });
        return { ...known, ...idle, hint: '', ...alert };
      }
      blocks.unshift(go('放進主機並開始', 'hand-back'), alt('先比較兩邊，再決定', 'compare'));
      return { ...known, ...idle, hint: '這台電腦的資料比較新。\n先放進主機，主機才會開。', ...alert };
    }
    if (!s.trial && host.inUse) return { ...known, ...idle, hint: '另一台電腦正在用主機的資料，在那一台換回來。\n剛剛才關掉的話，等 1 分半。', ...alert };
    return { ...known, ...idle, hint: hint('按中間的鈕開始'), power: { act: 'start-host', tip: '開主機' }, ...alert };
  };

  /** 這台電腦那一頁。 */
  const pcTab = (s, version) => {
    const blocks = [];
    const base = { blocks, update: !s.doing, devices: true, version };
    switch (s.pc) {
      case 'running': {
        if (!s.trial && s.host) blocks.push(alt('換回主機', 'ask-hand-back'));
        return { ...base, look: 'On', dot: 'green', tag: '開著', big: '這台電腦開著', hint: `按中間的鈕關閉${s.trial ? '' : '\n手機要開這台電腦的網址'}`, power: { act: 'ask-stop-pc', tip: '關掉這台電腦的伺服器' } };
      }
      case 'off':
        if (s.trial) return { ...base, look: 'Off', dot: '', tag: '關著', big: '這台電腦關著', hint: '按中間的鈕開始', power: { act: 'start-pc', tip: '開這台電腦的伺服器' } };
        if (s.holder === 'pc') return { ...base, look: 'Off', dot: '', tag: '關著', big: '這台電腦關著', hint: '最新的資料在這一台。\n按中間的鈕開始，或到「主機」那一頁換回去。', power: { act: 'start-pc', tip: '開這台電腦的伺服器' } };
        return { ...base, look: 'Off', dot: '', tag: '備援', big: '這台電腦關著，當備援', hint: s.host ? '要改用這台電腦時，按中間的鈕換過來' : swapping(s) ? '主機正在換成新版，好了會自己連上。' : '現在連不到主機。\n按中間的鈕，用最近的備份接手。', power: { act: 'take-over', tip: '換到這台電腦' } };
      case 'missing': return { ...base, look: 'Missing', dot: 'red', tag: '沒有裝', big: '找不到 iStock 的服務', hint: '先照安裝說明（installer\\README.md）第 11 步註冊服務，才能當備援。', update: false };
      case 'starting': return { ...base, look: 'Busy', dot: 'gold', tag: '啟動中', big: '這台電腦啟動中', hint: '' };
      case 'stopping': return { ...base, look: 'Busy', dot: 'gold', tag: '關閉中', big: '這台電腦關閉中', hint: '' };
      default: return { ...base, look: 'Busy', dot: 'gold', tag: '', big: '正在看這台電腦', hint: '' };
    }
  };

  /** 帳務要使用者處理的，放在那一台的分頁上。 */
  const bookCards = ({ books, host }, side) => {
    const { todo, held, confirm } = books;
    const out = [];
    const where = WHO[side];
    if (todo?.to === side) {
      const next = todo.code === 'no-code' ? button('收好復原碼', 'open', { page: 'books-code' }) : todo.code === 'ask' ? button('看一下', 'open', { page: 'books-ask' }) : button('再試一次', 'ask-books', { to: side, ...(todo.from ? { from: todo.from } : {}) });
      out.push(card('gold', `帳務還沒合進${where}`, `${todo.error}。\n${restoredSaid(side, todo.restored)}看盤不受影響，${todo.code === 'no-code' ? '' : '兩邊的'}帳務都在。${CUT.has(todo.code) ? `\n合好前，${where}可能不會收集帳務。` : ''}`, next));
    }
    if (confirm[side]) out.push(card('gold', `${where}的帳務要先確認帳戶`, '確認之前，不會再收集帳務。', button('怎麼做', 'open', { page: 'books-confirm', side })));
    if (held[side]) out.push(card('red', `${where}的帳務變少了`, '可能是改用了比較舊的檔。以前的備份都還留著。', button('處理', 'open', { page: 'books-held', side })));
    if (side !== 'host') return out;
    if (books.orphan) out.push(card('gold', '主機上沒有帳務了', '可能是刪掉了，或換了一台主機。這台電腦還留著以前的備份。', button('處理', 'open', { page: 'books-orphan' })));
    if (books.late && host && todo?.code !== 'no-code') {
      const { at } = books;
      out.push(card('gold', at.host ? `帳務的備份停在 ${day(at.host, now())}` : '帳務還沒有備份過', at.host ? '主機壞掉時，只找得回那天的。' : '主機壞掉的話，帳務就沒了。', books.code ? button('現在備份', 'back-up-books') : button('收好復原碼', 'open', { page: 'books-code' })));
    }
    return out;
  };

  /** 關掉面板前要先說的；沒有就是 null。 */
  const leaving = (s) => {
    if (['take-over', 'hand-back', 'books-host', 'books-pc'].includes(s.doing)) return '還在換，做完才會結束。確定要關掉控制面板嗎？';
    if (!s.trial && pcOn(s)) return '現在用的是這台電腦。關掉控制面板之後，主機就不知道這台電腦還在用。\n先換回主機再關比較好。確定要關掉控制面板嗎？';
    return null;
  };

  /** 畫面要的全部；沒連接過主機時只有 { paired: false }。 */
  function view(version = '') {
    const s = state();
    if (!s.paired) return { paired: false };
    if (s.host) updatingAt = s.host.updating || (s.host.unproven && s.host.want === 'on') ? now() : -Infinity;
    const tabs = { host: hostTab(s), pc: pcTab(s, version) };
    for (const side of ['host', 'pc']) {
      const tab = tabs[side];
      if (s.books && !s.trial) tab.blocks.push(...bookCards(s, side));
      if (s.revoking[side]) tab.blocks.push({ kind: 'small', text: `還有 ${s.revoking[side]} 台弄丟的裝置要在${WHO[side]}上撤銷，開之前會先做` });
      if (s.interrupted && s.pc !== 'running' && s.host?.server !== 'running') tab.blocks.unshift(card('red', '上次換到一半，控制面板被關掉了', '兩邊可能都關著，看一下要開哪一台再按。'));
      if (said?.side === side) {
        // 說過兩邊都關著，之後看到有一邊開著：原因留著，那一句收掉。
        const on = said.both && (pcOn(s) || s.host?.server === 'running');
        tab.blocks.unshift(card(said.tone, on ? '沒有做成' : said.title, on ? said.text.replace(`。${BOTH_OFF}`, '') : said.text, said.button ?? button('知道了', 'dismiss')));
      }
    }
    if (s.trial) tabs.host.blocks.push({ kind: 'small', text: '主機還在用模擬行情試跑：\n兩台各開各的，還不能換來換去。' });
    if (DOING[s.doing]) {
      const list = STEPS[s.doing]?.filter(([id]) => (id === 'pack' ? s.doing === 'take-over' || s.step === 'pack' : id !== 'books' || s.books));
      const busy = { look: 'Busy', big: DOING[s.doing], blocks: list ? [steps(list, s.step)] : [], update: false, power: undefined, hint: list ? `大約 ${s.books ? '1 到 3' : '1'} 分鐘，這段時間手機會斷線。\n跳出 Windows 的確認視窗時按「是」。` : s.doing === 'books-host' ? '主機會先停一下，好了自己開回來' : '' };
      const sides = { 'take-over': ['host', 'pc'], 'hand-back': ['host', 'pc'], compare: ['host', 'pc'], 'start-pc': ['pc'], 'stop-pc': ['pc'], 'books-pc': ['pc'] }[s.doing] ?? ['host'];
      for (const side of sides) Object.assign(tabs[side], busy, { dot: 'gold', tag: '處理中' });
    }
    const using = pcOn(s) ? 'pc' : 'host';
    // 還沒看過就不說先停在哪一頁：一說就定了。
    const first = s.pc === 'unknown' && !s.host && !s.error ? null : using;
    // 右下角的圖示：有一台在處理就閃，有一台開著就亮。
    const lead = tabs[using];
    const key = Object.values(tabs).some((tab) => tab.look === 'Busy') ? 'busy' : Object.values(tabs).some((tab) => tab.look === 'On') ? 'on' : 'off';
    return {
      paired: true, first, tabs, leaving: leaving(s),
      canPair: { host: s.host?.server === 'running', pc: s.pc === 'running' },
      tray: { key, text: lead.big, side: using, power: lead.power?.tip ?? null },
    };
  }

  /** 換好之後，帳務那一半怎麼了；沒合成的有自己的一張卡，這裡不說。 */
  const booksSaid = (books) => (books?.done ? `\n帳務也合過去了，核對過一筆不少。${restoredSaid(books.to, books.restored)}` : '');
  const restoredSaid = (side, restored) => (restored ? `${WHO[side]}的帳務檔${restored === 'missing' ? '不見了' : '壞了'}，先改用前一晚的才合併。` : '');
  /** 帳務會不會跟著換：還沒收好復原碼的話先說。 */
  const booksAhead = (s, has) => (!s.books || !has ? [] : s.books.code ? ['帳務也會一起合併過去，兩邊的都留著。'] : [card('gold', '帳務不會跟著換', '還沒收好復原碼。先收好，帳務才會一起合併。', button('收好復原碼', 'open', { page: 'books-code' }))]);

  /** 帳務也要合併時會久一點。 */
  const minutes = (has) => (has && state().books.code ? '1 到 3' : '1');

  /** 換過來、換回做完：成功說手機要開哪一台，沒成功說原因；兩邊都改過就給他選。 */
  const finish = (name, side, answer, args) => {
    if (answer.ok) {
      say(side, undefined);
      if (name === 'take-over') say('pc', { tone: 'gold', title: '換好了，現在用這台電腦', text: `手機和平板要改開這台電腦的網址。今天缺的 K 線明天補。${answer.result.kept === false ? '\n這台電腦原本那一份的備份沒有存好。' : ''}${booksSaid(answer.result.books)}` });
      if (name === 'hand-back') say('host', { tone: 'gold', title: '換好了，現在用主機', text: `手機和平板改回開主機的網址。${booksSaid(answer.result.books)}` });
      return { page: null, side };
    }
    const failed = () => { say(side, { tone: 'red', title: answer.bothOff ? '沒有做成，兩邊可能都關著' : '沒有做成', text: answer.error, both: answer.bothOff }); };
    if (answer.compare) {
      // 選之前按了取消，主畫面也要說。
      if (answer.bothOff) failed();
      return { page: pages.choose({ name, compare: answer.compare, now: now(), sure: args?.sure, bothOff: answer.bothOff }) };
    }
    if (name === 'take-over' && 'backup' in answer) return { page: pages.fromBackup({ backup: answer.backup, error: answer, now: now() }) };
    failed();
    return { page: null, side };
  };
  /** 要好幾分鐘的：先回主畫面看步驟。 */
  const flow = async (name, side, args = {}) => { said = undefined; changed({ page: null, side }); return finish(name, side, await run(name, args), args); };
  const short = async (name, side) => finish(name, side, await run(name));

  const acts = {
    look: async () => { await run('look'); return {}; },
    dismiss: async () => { said = undefined; changed(); return {}; },
    ack: async ({ id }) => { ack.set(id); changed(); return {}; },
    close: async () => ({ page: null }),
    open: async (args) => {
      const s = state();
      if (args.page === 'devices-revoke') return { page: pages.revoke({ lists: (await run('devices')).result, side: args.side, id: args.id }) };
      if (args.page === 'books-code' || (args.page === 'books-confirm' && args.side === 'pc')) {
        const answer = await run(args.page === 'books-code' ? 'books-code' : 'books-line');
        return answer.ok ? { page: bookPages[args.page]({ s, ...(args.page === 'books-code' ? answer.result : { side: 'pc', lines: answer.result }) }) } : { note: answer.error };
      }
      if (Object.hasOwn(bookPages, args.page) && s.books) return { page: bookPages[args.page]({ s, now: now(), side: args.side === 'pc' ? 'pc' : 'host' }) };
      return OPEN.includes(args.page) ? { page: pages[args.page]({ s, now: now(), side: args.side, books: bookRows(s, now()) }) } : { note: '沒有這一頁' };
    },

    // 開關
    'stop-host': async () => ({ page: pages.confirm('關掉主機', [`${trading()}手機和平板會連不上，到價提醒也不會響，要到這裡再按一次才會開。`, ...(state().trial ? [] : ['要改用這台電腦的話，到「這台電腦」那一頁換過來，不用先關。'])], go('關掉主機', 'stop-host-now')) }),
    'stop-host-now': () => { changed({ page: null, side: 'host' }); return short('stop-host', 'host'); },
    'start-host': () => short('start-host', 'host'),
    'ask-stop-pc': async () => {
      const s = state();
      const back = !s.trial && s.host;
      return { page: pages.confirm('關掉這台電腦的', [`${trading()}手機和平板會連不上，到價提醒也不會響。`, ...(back ? ['主機不會自己開。要改用主機的話，按「換回主機」。'] : [])], go('關掉', 'stop-pc'), ...(back ? [alt('換回主機', 'hand-back')] : [])) };
    },
    'stop-pc': () => { changed({ page: null, side: 'pc' }); return short('stop-pc', 'pc'); },
    'start-pc': async ({ checks }) => {
      changed({ page: null, side: 'pc' });
      const answer = await run('start-pc', { sure: checks?.sure === true });
      // 連不到主機：要使用者說確定它關著。
      if (!answer.ok && !checks?.sure && !state().host && !state().trial && answer.code !== 'take-over-first') return { page: pages.sureHostOff(answer.error) };
      return finish('start-pc', 'pc', answer);
    },

    // 換過來、換回：先說會怎樣，再確認。連不到主機時不用問，直接給備份的那一頁。
    'take-over': async () => {
      await run('look');
      if (!state().host) return flow('take-over', 'pc');
      return { page: pages.confirm('換到這台電腦', ['主機會先停下來待命，自選股、畫線、提醒和設定一起帶過來。', ...booksAhead(state(), state().books?.host), '手機和平板要改開這台電腦的網址。', `大約 ${minutes(state().books?.host)} 分鐘，這段時間會斷線。Windows 跳出確認視窗時按「是」。`], go('換到這台電腦', 'take-over-now')) };
    },
    'take-over-now': ({ choice, checks, sure }) => flow('take-over', 'pc', { choice, sure: sure === true || checks?.sure === true }),
    'ask-hand-back': async () => ({ page: pages.confirm('換回主機', ['這台電腦會先關掉，資料一起放回主機，主機再開始。', ...booksAhead(state(), state().books?.pc), '手機和平板改回開主機的網址。', `大約 ${minutes(state().books?.pc)} 分鐘，這段時間會斷線。Windows 跳出確認視窗時按「是」。`], go('換回主機', 'hand-back')) }),
    'hand-back': ({ choice }) => flow('hand-back', 'host', { choice }),
    compare: async () => {
      const answer = await run('compare');
      return answer.ok ? { page: pages.choose({ name: 'hand-back', compare: answer.result, now: now() }) } : finish('compare', 'host', answer);
    },

    // 主機
    update: async ({ anytime }) => {
      const answer = await run('update', { anytime: anytime === true });
      if (answer.code === 'market-open') return { page: pages.marketOpen() };
      return finish('update', 'host', answer);
    },
    'back-up': async () => { const answer = await run('back-up'); return refresh(answer, answer.ok ? '備份好了' : undefined); },
    // 帳務
    'books-kept': async ({ id }) => {
      const answer = await run('books-kept', { id });
      if (!answer.ok) return { note: answer.error };
      const s = state();
      if (s.books?.todo?.code === 'no-code') return { page: bookPages['books-merge']({ s, to: s.books.todo.to, from: s.books.todo.from }) };
      if (s.books?.host && s.holder !== 'pc') return acts['back-up-books']();
      return refresh({ ok: true }, '收好了。帳務換到主機時會一起合併，之後每天備份。');
    },
    'back-up-books': async () => {
      const work = run('back-up-books');
      const answer = await Promise.race([work, soon()]);
      const told = ({ result }) => (result?.fewer ? '備份好了，但是比上一份少：回主畫面看' : '帳務備份好了');
      if (answer) return refresh(answer, answer.ok ? told(answer) : undefined);
      // 帳務多的時候要好幾分鐘：不讓面板等它，做完寫在主機那一頁；他先去做別的而停下來的不用說。
      void work.then((done) => { if (done.code !== 'stopped') say('host', done.ok ? { tone: 'gold', title: '帳務備份', text: told(done) } : { tone: 'red', title: '帳務沒有備份成', text: done.error }); });
      return refresh({ ok: true }, '正在備份，可以先做別的');
    },
    'ask-books': async ({ to, from }) => ({ page: bookPages['books-merge']({ s: state(), to: to === 'pc' ? 'pc' : 'host', from }) }),
    'books-merge': async ({ to, same, from }) => {
      const side = to === 'pc' ? 'pc' : 'host';
      said = undefined;
      changed({ page: null, side });
      const answer = await run('books-merge', { to: side, same, from });
      if (!answer.ok) return finish('books-merge', side, answer);
      // 沒合成的有自己的一張卡。
      if (answer.result?.done) say(side, { tone: 'gold', title: `帳務合進${WHO[side]}了`, text: `和來源核對過，一筆不少。${restoredSaid(side, answer.result.restored)}` });
      if (!answer.result) say(side, { tone: 'gold', title: '沒有要合併的帳務', text: '另一邊現在沒有帳務。' });
      return { page: null, side };
    },
    'books-confirmed': async ({ side }) => { await run('books-confirmed', { side }); return { page: null, side }; },
    'books-skip': async ({ to }) => {
      const from = state().books?.todo?.from;
      await run('books-skip', { to });
      say(to, { tone: 'gold', title: '先不合併了', text: from ? '以前的備份都還在。' : '兩邊的帳務都還在。下次換過去時會再試一次。' });
      return { page: null, side: to };
    },
    'books-release': async ({ side }) => { await run('books-release', { side }); return { page: null, side }; },
    'ask-books-drop': async () => ({ page: pages.confirm('刪掉帳務的備份', [`這台電腦上的 ${state().books?.copies ?? 0} 份帳務備份都會刪掉，刪了就找不回來。`], go('刪掉', 'books-drop')) }),
    'books-drop': async () => {
      const answer = await run('books-drop');
      if (!answer.ok || answer.result.left) return { note: answer.ok ? `還有 ${answer.result.left} 份刪不掉，等一下再試` : answer.error };
      say('host', { tone: 'gold', title: '帳務的備份刪掉了', text: '這台電腦上的備份都刪了。' });
      return { page: null, side: 'host' };
    },
    kbars: async ({ inputs }) => {
      const dir = inputs?.dir?.trim();
      if (!dir && !state().kbars.dir) return { page: pages.kbars({ s: state() }) };
      const work = run('kbars', dir ? { dir } : {});
      const answer = await Promise.race([work, soon()]);
      const told = ({ result }) => (result.copied ? `同步好了：抓了 ${result.copied} 個檔` : '已經是最新的，不用抓');
      if (answer) return refresh(answer, answer.ok ? told(answer) : undefined);
      // 第一次要抓很久：不讓面板等它，做完寫在主機那一頁。
      void work.then((done) => { say('host', done.ok ? { tone: 'gold', title: 'K 棒檔', text: told(done) } : { tone: 'red', title: 'K 棒檔沒有同步完', text: done.error }); });
      return refresh({ ok: true }, '正在同步，可以先做別的');
    },
    logs: async () => { const answer = await run('logs'); return refresh(answer, answer.ok ? `抓好了 ${answer.result.count} 個檔` : undefined, answer.result?.folder); },
    'save-keys': async ({ kind, inputs }) => {
      const set = { quotes: 'sinopac', accounting: 'sinopac-accounting' }[kind]; // leak-ok: 保管處裡的名稱，不是金鑰
      const [api, secret] = [inputs?.api?.trim(), inputs?.secret?.trim()];
      if (!set || !api || !secret) return { note: '兩格都要填' };
      for (const [name, value] of [[`${set}.api-key`, api], [`${set}.secret-key`, secret]]) {
        const answer = await run('set-secret', { name, value });
        if (!answer.ok) return { note: name.endsWith('.api-key') ? answer.error : `只存進 API 金鑰，密鑰沒有存進去：${answer.error}。主機上現在兩段對不起來，兩格要一起重填再存一次。`, clear: true };
      }
      return { page: pages.keys({ s: state(), now: now(), note: '存進主機了' }) };
    },
    'keys-close': async () => { const answer = await run('keys-close'); return answer.ok ? { page: pages.keys({ s: state(), now: now() }) } : { note: answer.error }; },
    'support-ends': async ({ clear, inputs }) => {
      const answer = await run('support-ends', { day: clear ? null : inputs?.day?.trim() });
      return answer.ok ? { page: pages.more({ s: state(), now: now(), side: 'host', books: bookRows(state(), now()) }) } : { note: answer.code === 'bad-args' ? '日期要寫成 2031-06-30 這樣' : answer.error };
    },
    connect: async ({ inputs }) => {
      const answer = await run('connect', { address: inputs?.address, code: inputs?.code });
      if (!answer.ok) return { note: answer.error };
      const { forgot } = answer.result;
      say('host', { tone: 'gold', title: '連上主機了', text: forgot ? `上一台主機上還有 ${forgot} 台弄丟的裝置沒撤銷到，要到那一台上撤銷。` : '兩台都在上面的分頁，一頁管一台。' });
      return { page: null, side: 'host' };
    },
    disconnect: async () => {
      const answer = await run('disconnect');
      if (!answer.ok) return { note: answer.error };
      const { told, id, revoking, line } = answer.result;
      return told && !revoking && !line ? { page: null, side: 'pc' } : { page: pages.untold({ told, id, revoking, line }) };
    },
    revoke: async ({ checks }) => {
      const picked = (side) => Object.entries(checks ?? {}).filter(([id, on]) => on && id.startsWith(`${side}:`)).map(([id]) => id.slice(side.length + 1));
      const [host, pc] = [picked('host'), picked('pc')];
      if (!host.length && !pc.length) return { note: '至少勾一個' };
      const answer = await run('revoke', { host, pc });
      if (!answer.ok) return { note: answer.error };
      const left = Object.entries(answer.result).filter(([, count]) => count).map(([side, count]) => `${WHO[side]}的 ${count} 台現在做不到，連上時、開之前會先撤銷`);
      return { page: null, devices: true, note: left.length ? left.join('；') : `已撤銷 ${host.length + pc.length} 台` };
    },
  };
  /** 「更多」那一頁的動作：做完重畫那一頁，結果寫在下面。 */
  const refresh = (answer, note, folder) => ({ page: pages.more({ s: state(), now: now(), side: 'host', books: bookRows(state(), now()), note: note ?? answer.error, bad: !answer.ok, folder }) });

  return {
    view,
    async press(act, args) {
      if (!Object.hasOwn(acts, act)) return { note: '不認得的動作：控制面板關掉再打開' };
      return acts[act](args && typeof args === 'object' ? args : {});
    },
  };
}
