// 控制面板關於帳務的小頁面與「更多」裡的那幾列（ui.mjs 決定什麼時候開；種類見 ui-pages.mjs）。
// 只寫代稱與幾筆，不出現股數、金額、帳號、代稱對到誰。
import { moment } from './ui-text.mjs';

const go = (text, act, args, more) => ({ kind: 'go', text, act, args, ...more });
const alt = (text, act, args) => ({ kind: 'alt', text, act, args });
const cancel = alt('取消', 'close');
const text = (words) => ({ kind: 'text', text: words });
const small = (words) => ({ kind: 'small', text: words });
const row = (title, words, button) => ({ kind: 'row', title, text: words, button });
const WHO = { host: '主機', pc: '這台電腦' };
const open = (text, page) => ({ text, act: 'open', args: { page } });

/** 「更多」裡的那幾列；沒有帳務的人一列都沒有。 */
export function bookRows({ books, trial, holder, doing }, now) {
  if (!books) return [];
  if (trial) return [row('帳務備份', '主機還在用模擬行情試跑，不備份')];
  if (books.orphan) return [row('帳務備份', `主機上沒有帳務，這台電腦還有 ${books.copies} 份備份`, open('處理', 'books-orphan'))];
  if (!books.code) return [row('帳務備份', '還沒開始：要先收好復原碼', open('開始', 'books-code'))];
  const side = holder === 'pc' ? 'pc' : 'host';
  const code = row('帳務的復原碼', '電腦壞了，要靠它打開帳務的備份', open('看', 'books-code'));
  if (doing === 'back-up-books') return [row('帳務備份', '正在備份，可以先做別的'), code];
  // 主機還沒有帳務：換過去時才搬。
  if (!books[side] && !books.at[side]) return [row('帳務備份', side === 'host' ? '帳務還在這台電腦，換到主機時一起搬' : '這台電腦上還沒有帳務'), code];
  return [row('帳務備份', `${books.at[side] ? `${moment(books.at[side], now)}，留最近 3 份` : '還沒有備份'}\n面板開著時每天自動做一次`, { text: '現在備份', act: 'back-up-books' }), code];
}

export const bookPages = {
  'books-code': ({ code, id, kept }) => ({ title: kept ? '帳務的復原碼' : '收好復原碼', blocks: [
    text('帳務的備份有加密，鑰匙存在這台電腦。電腦壞了或重裝，要有這串字才打得開備份。'),
    { kind: 'code', big: true, text: code.match(/.{7}-.{7}/g).join('\n'), copy: code },
    small('請收進密碼管理程式。不要貼給任何人，也不要貼給 AI：有它和備份檔，就看得到全部的帳務。'),
    ...(kept ? [go('好', 'close')] : [{ kind: 'check', id: 'kept', text: '我已經收好了' }, go('開始備份', 'books-kept', { id }, { needs: 'kept' }), cancel]),
  ] }),

  /** 合併之前先說會怎樣；放進主機時它要停一下。 */
  'books-merge'({ s, to, from }) {
    const stops = to === 'host' && s.host?.want === 'on';
    return { title: `把帳務合進${WHO[to]}`, blocks: [
      text('兩邊的帳務都會留著，只加上缺的。'),
      ...(stops ? [text('主機會先停一兩分鐘，這段時間手機和平板會斷線，到價提醒也不會響。好了會自己開回來。')] : []),
      go('開始合併', 'books-merge', { to, ...(from ? { from } : {}) }), ...(s.books?.todo?.to === to && s.books.todo.from === from ? [alt('不要合併了', 'books-skip', { to })] : []), cancel,
    ] };
  },

  'books-ask'({ s }) {
    const { todo } = s.books;
    if (!todo?.ask) return { title: '帳務', blocks: [text('已經處理好了。'), go('好', 'close')] };
    return { title: '是同一個帳戶嗎？', blocks: [
      text('兩邊的帳務用同一個代稱，但看不出是不是同一個帳戶。下面是兩邊都查過的那幾天。'),
      ...todo.ask.map(({ account, same, differ }) => row(account, `${same} 筆一樣，${differ} 筆只有一邊有`)),
      ...(todo.to === 'host' && s.host?.want === 'on' ? [small('按下去之後主機會停一兩分鐘，好了自己開回來。')] : []),
      go('是同一個，合併', 'books-merge', { to: todo.to, same: todo.ask.map((one) => one.account), ...(todo.from ? { from: todo.from } : {}) }), alt('不是，不要合併', 'books-skip', { to: todo.to }), cancel,
    ] };
  },

  /** lines：這台電腦的那兩行；主機的寫在這裡。 */
  'books-confirm': ({ side, lines = ['./istock admin accounting-confirm', './istock admin accounting-auto on'] }) => ({ title: '確認是哪個帳戶', blocks: [
    text(side === 'host' ? '說好代稱是哪個帳戶，主機才會再收集帳務。金鑰要先放好。' : '說好代稱是哪個帳戶，這台電腦才會再收集帳務。'),
    { kind: 'code', text: lines[0], label: side === 'host' ? '先在主機的終端機輸入：' : '先在 PowerShell 貼上：' },
    small('它會列出帳號最後兩碼，照著選。\n那一段不要貼給別人。'),
    { kind: 'code', text: lines[1], label: '再打開每天自動收集（開過也可以再輸入）：' },
    go('做好了', 'books-confirmed', { side }), alt('晚點再做', 'close'),
  ] }),

  'books-held': ({ s, side }) => ({ title: '帳務變少了', blocks: [
    text(`${WHO[side]}最近一次的帳務備份比之前的少。舊的 ${s.books.held[side]} 份先收起來了，可以把少掉的合併回去。`),
    go('合併回去', 'ask-books', { to: side, from: 'held' }), alt('不用，照平常備份', 'books-release', { side }), cancel,
  ] }),

  'books-orphan': ({ s }) => ({ title: '以前的帳務備份', blocks: [
    text(`主機上沒有帳務了（刪掉了，或換了一台主機）。這台電腦還留著 ${s.books.copies} 份加密的備份。`),
    ...(s.books.code ? [go('放進主機', 'ask-books', { to: 'host', from: 'backup' })] : [go('放進主機要先收好復原碼', 'open', { page: 'books-code' })]),
    alt('刪掉這些備份', 'ask-books-drop'), cancel,
  ] }),
};
