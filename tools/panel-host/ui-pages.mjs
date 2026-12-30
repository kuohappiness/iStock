// 控制面板的小頁面（ui.mjs 決定什麼時候開）：每一頁是 { title, blocks }，由 installer/istock-panel-host.ps1 照著畫。
// 一塊的種類：text、small、card、row（右邊一顆小鈕）、sec（小標題）、table、check（勾選）、input（可以是 secret、folder）、code（一行指令，可以複製）、go、alt、steps。
// 按鈕帶 act 與 args；needs 是要先勾哪一個才能按。這一頁填的 inputs、勾的 checks 會跟著送。
import { day, moment, size } from './ui-text.mjs';

const go = (text, act, args, more) => ({ kind: 'go', text, act, args, ...more });
const alt = (text, act, args) => ({ kind: 'alt', text, act, args });
const cancel = alt('取消', 'close');
const text = (words) => ({ kind: 'text', text: words });
const small = (words) => ({ kind: 'small', text: words });
const row = (title, words, button) => ({ kind: 'row', title, text: words, button });
const sec = (words) => ({ kind: 'sec', text: words });

/** 一份資料裡有什麼，一句話。 */
const inside = (info) => `${info.instruments} 檔自選股、${info.groups} 組、${info.drawings} 條畫線、${info.alerts} 個提醒`;
const SURE = { kind: 'check', id: 'sure', text: '我確定主機那一份沒有在跑（主機關機、沒電，或已經到主機上關掉）' };

export const pages = {
  /** lines 可以夾著一塊一塊的（例如 card）。 */
  confirm: (title, lines, ...buttons) => ({ title, blocks: [...lines.map((one) => (typeof one === 'string' ? text(one) : one)), ...buttons, cancel] }),

  marketOpen: () => ({ title: '更新主機', blocks: [
    { kind: 'card', tone: 'gold', title: '現在是盤中', text: '換成新版時行情會斷一兩分鐘，斷線時的走勢之後會補上。' },
    go('收盤後我再按', 'close'), alt('現在就更新', 'update', { anytime: true }),
  ] }),

  /** 兩邊都改過，或使用者想先看：不一樣的標出來。name 是做到一半的那件事。 */
  choose({ name, compare, now, sure = false, bothOff }) {
    const { host, pc } = compare;
    const rows = [
      ['最後改過', (one) => (one.changedAt ? moment(one.changedAt, now) : '沒有改過')], ['自選股', (one) => `${one.instruments} 檔`], ['群組', (one) => `${one.groups} 組`],
      ['畫線', (one) => `${one.drawings} 條`], ['提醒', (one) => `${one.alerts} 個`], ['備註', (one) => `${one.notes} 則`],
    ].map(([label, say]) => { const cells = [host, pc].map((one) => (one ? say(one) : '沒有')); return { label, cells, differs: cells[0] !== cells[1] }; });
    const act = name === 'take-over' ? 'take-over-now' : 'hand-back';
    // 連不到主機時說過「確定關了」的，一起帶過去，不然又回去問同一件事。
    const keep = (choice) => ({ choice, ...(sure ? { sure } : {}) });
    return { title: '要留哪一份？', blocks: [
      ...(bothOff ? [{ kind: 'card', tone: 'red', title: '現在兩邊可能都關著', text: '選了要留哪一份才會開。先不選的話，要回去自己開一台。' }] : []),
      text('主機和這台電腦的資料只能留一份。'),
      { kind: 'table', head: ['', '主機', '這台電腦'], rows },
      ...(host ? [alt('留主機的', act, keep('host'))] : []), ...(pc ? [alt('留這台電腦的', act, keep('pc'))] : []),
      small('沒留的那一份會先備份，之後還找得回來。'), cancel,
    ] };
  },

  /** 連不到主機時接手：用最近的備份，寫明會少掉什麼。 */
  fromBackup: ({ backup, error, now }) => ({ title: backup ? '用備份接手' : '沒有備份', blocks: [
    backup
      ? { kind: 'card', title: `${moment(backup.at, now)} 的備份`, text: `${inside(backup.info)}\n${backup.from === 'host' ? '之後在主機改的不會在裡面' : '這一份是這台電腦上次用的'}` }
      : { kind: 'card', tone: 'gold', title: '這台電腦沒有主機的備份', text: '會用這台電腦上次留下的資料開，在主機改過的不會在裡面。' },
    small(`${error.error}。\n手機要改開這台電腦的網址，今天缺的 K 線明天補。`),
    SURE, go('用這台電腦開始', 'take-over-now', {}, { needs: 'sure' }), cancel,
  ] }),
  sureHostOff: (error) => ({ title: '開這台電腦的', blocks: [text(`${error}。兩台同時登入券商會互相踢掉，所以要先確定主機沒有在跑。`), SURE, go('用這台電腦開始', 'start-pc', {}, { needs: 'sure' }), cancel] }),

  connect: ({ s }) => ({ title: '連接主機', blocks: [
    { kind: 'code', text: './istock panel', label: '在主機的終端機輸入這一行，把它印出來的網址和配對碼填在下面。' },
    { kind: 'input', id: 'address', label: '網址', hint: 'https://…' }, { kind: 'input', id: 'code', label: '配對碼' },
    go(s.paired ? '重新連接' : '連接', 'connect'), small('配對碼 5 分鐘內有效、只能用一次。'),
  ] }),
  disconnect: ({ s }) => (s.holder === 'pc' && !s.trial
    ? pages.confirm('中斷和主機的連接', ['現在最新的資料在這台電腦，主機在待命。先換回主機再中斷，不然主機不會自己開，也拿不到這裡改過的東西。', '之後這裡只管這台電腦。'], ...(s.host ? [go('先換回主機', 'hand-back')] : []), alt('還是要中斷', 'disconnect'))
    : pages.confirm('中斷和主機的連接', ['之後這裡只管這台電腦，也不會再備份主機的資料。主機照原本的樣子，手機不受影響。'], go('中斷連接', 'disconnect'))),
  untold: ({ told, id, revoking, line }) => ({ title: '已經中斷連接', blocks: [
    ...(told ? [] : [
      { kind: 'card', tone: 'gold', title: '主機那邊還認得這台電腦', text: '剛才連不到主機，沒有撤銷到。到主機的終端機輸入下面這一行。' },
      { kind: 'code', text: `./istock revoke-panel ${id}` },
    ]),
    ...(revoking ? [{ kind: 'card', tone: 'red', title: `主機上還有 ${revoking} 台弄丟的裝置沒撤銷`, text: '這裡不會再補做：再連回同一台主機，或到主機的終端機撤銷。' }] : []),
    ...(line ? [
      { kind: 'card', tone: 'gold', title: '這台電腦現在不會上傳 K 棒', text: '把 K 棒放在私人 repo 的話：開這台電腦的伺服器，再打開 PowerShell 貼上下面這一行，之後就由它上傳。沒有放的不用做。' },
      { kind: 'code', text: line },
    ] : []),
    go('好', 'close'),
  ] }),

  /** 「更多」：只管這一頁的那一台。 */
  more({ s, now, side, note, bad, folder, books = [] }) {
    if (!s.paired) return { title: '更多', blocks: [row('連接主機', '有一直開著的 Linux 主機時，從這裡管它，這台電腦當備援。', { text: '連接', act: 'open', args: { page: 'connect' } })] };
    if (side === 'pc') return { title: '更多', blocks: [row('和主機的連接', s.host ? '連著' : '現在連不到', { text: '重新連接', act: 'open', args: { page: 'connect' } }), row('不再用主機', '這裡只管這台電腦', { text: '中斷', act: 'open', args: { page: 'disconnect' } })] };
    const { backup, kbars, host } = s;
    const gate = host?.keyGate;
    const doing = kbars.doing && (kbars.doing.name ? `正在抓第 ${kbars.doing.copied + 1} 個檔` : '正在比對');
    const last = kbars.at ? `${moment(kbars.at, now)} 抓了 ${kbars.copied ?? 0} 個檔${kbars.bytes ? `、${size(kbars.bytes)}` : ''}` : '還沒同步過';
    return { title: '更多', live: true, blocks: [
      row('備份', s.trial ? '主機還在用模擬行情試跑，不備份' : `${backup.at ? `${moment(backup.at, now)}，留最近 14 份` : '還沒有備份'}\n面板開著時每天自動做一次`, s.trial ? undefined : { text: '現在備份', act: 'back-up' }),
      ...books,
      row('K 棒檔', s.trial ? '主機還在用模擬行情試跑，不同步' : doing || last, s.trial || doing ? undefined : { text: kbars.dir ? '同步' : '選資料夾', act: 'kbars' }),
      ...(kbars.dir && !s.trial && !doing ? [row('K 棒的資料夾', kbars.dir, { text: '換一個', act: 'open', args: { page: 'kbars' } })] : []),
      row('記錄檔', `${s.logsAt ? `上次 ${moment(s.logsAt, now)}` : '抓最近 14 天到這台電腦'}，給 AI 找問題用`, { text: '抓下來', act: 'logs' }),
      row('主機的金鑰', !host ? '連不到主機' : gate.kind === 'open' ? '驗過了，可以放' : gate.kind === 'trial' ? '准許驗一次' : gate.unlocked ? '關上了：下單鎖沒有開' : '現在還不能放', { text: '看', act: 'open', args: { page: 'keys' } }),
      row('主機的安全更新', !host ? '連不到主機' : host.supportEnds ? `到 ${host.supportEnds}` : '還沒記下哪一天停止', { text: host?.supportEnds ? '改' : '記下', act: 'open', args: { page: 'support' } }),
      ...(note ? [{ kind: 'note', bad: bad === true, text: note }] : []),
      ...(folder ? [alt('打開那個資料夾', 'local:folder', { path: folder })] : []),
    ] };
  },
  kbars: ({ s }) => ({ title: 'K 棒檔放哪裡', blocks: [
    text('主機每天抓的 K 棒會同步到這個資料夾，給別的軟體用。選一個空的，或之前同步過的。'),
    { kind: 'input', id: 'dir', label: '資料夾', folder: true, value: s.kbars.dir ?? '' }, go('同步到這裡', 'kbars'), cancel,
  ] }),
  support: ({ s }) => ({ title: '主機的安全更新', blocks: [
    text('主機的系統哪一天停止安全更新：到期前半年開始，這裡和 App 的設定頁都會提醒。'),
    { kind: 'input', id: 'day', label: '日期', hint: '2031-06-30', value: s.host?.supportEnds ?? '' }, go('記下來', 'support-ends'),
    ...(s.host?.supportEnds ? [alt('不記了', 'support-ends', { clear: true })] : []), cancel,
  ] }),

  /** 主機的金鑰：這裡只放得進去、關得上；要准許只能到主機的終端機。 */
  keys({ s, now, note }) {
    const title = '主機的金鑰';
    const gate = s.host?.keyGate;
    const said = note ? [{ kind: 'note', text: note }] : [];
    if (!gate) return { title, blocks: [text('連不到主機，先回去看主機怎麼了。')] };
    const fields = (kind, label, disabled) => [sec(label), { kind: 'input', id: 'api', group: kind, secret: true, label: 'API 金鑰', disabled }, { kind: 'input', id: 'secret', group: kind, secret: true, label: '密鑰', disabled }, go('存進主機', 'save-keys', { kind }, { group: kind, disabled })];
    const close = { text: '現在關上', act: 'keys-close' };
    const after = small('存進去之後，這裡和主機都不會再顯示內容。');
    if (gate.kind === 'closed' && gate.unlocked) return { title, live: true, blocks: [
      { kind: 'card', tone: 'red', title: '主機自己關上了：下單鎖沒有開', text: '上次確認時，看盤那把金鑰在主機上可能下得了單，所以主機不再用它。\n請到券商的網站把那把金鑰作廢，先不要再放新的。' }, ...said,
    ] };
    if (gate.kind === 'closed') return { title, live: true, blocks: [
      { kind: 'card', tone: 'gold', title: '現在還不能放金鑰', text: '要先確認看盤這把金鑰在主機上下不了單。確認之前，主機一律不收真的金鑰。' },
      { kind: 'code', text: './istock keys allow', label: '要放的時候，在主機的終端機輸入：' }, ...fields('quotes', '看盤', true), ...said,
    ] };
    if (gate.kind === 'trial') return { title, blocks: [
      row('可以放金鑰', `還有 ${Math.max(1, Math.ceil((gate.until - now) / 60_000))} 分鐘，時間到會自己關上`, close), ...fields('quotes', '看盤', false), after, ...said,
    ] };
    return { title, blocks: [row('可以放金鑰', '下單鎖驗過了', close), ...fields('quotes', '看盤', false), ...fields('accounting', '帳務', false), after, ...said] };
  },

  /** 撤銷：兩邊的配對是分開的，手機弄丟時兩邊都要擋。同一個名字的先幫他勾好。 */
  revoke({ lists, side, id }) {
    const order = side === 'pc' ? ['pc', 'host'] : ['host', 'pc'];
    const target = lists[side].devices.find((one) => one.id === id);
    const who = { host: '主機', pc: '這台電腦' };
    const checks = order.flatMap((at) => lists[at].devices.map((one) => ({
      kind: 'check', id: `${at}:${one.id}`, on: at === side ? one.id === id : Boolean(target?.name) && one.name === target.name,
      text: `${who[at]}的「${one.name || one.label}」`, small: `${one.name ? `${one.label}，` : ''}${lists[at].fresh ? '馬上斷線' : '現在做不到，連上時、開之前會先撤銷'}`,
    })));
    // 這一台、同一個名字的排前面。
    checks.sort((a, b) => Number(b.on) - Number(a.on));
    const other = side === 'pc' ? 'host' : 'pc';
    return { title: '撤銷裝置', blocks: [
      text('要擋掉哪幾個？擋掉之後要重新配對才能再用。手機弄丟時，兩邊的都要勾。'), ...checks,
      ...(lists[other].known ? [] : [small(`還沒看過${who[other]}的清單：那一邊開著時再來看一次。`)]),
      go('撤銷勾起來的', 'revoke'), cancel,
    ] };
  },
};
