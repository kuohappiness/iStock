// 到價提醒的提示與拒絕原因寫給人看的話（第一批 4d；設提醒的視窗用）。不碰 DOM，單元測試也載得了。
import type { AlertNote } from '@istock/sdk';

/** 伺服器的提示寫給人看的。 */
export function noteText(note: AlertNote, aligned?: string): string {
  switch (note) {
    case 'aligned': return aligned ? `價位對不齊升降單位，存成 ${aligned}。` : '價位對不齊升降單位，存成最近的一檔。';
    case 'unreachable': return '這個價位超出今天的漲跌停，今天碰不到（照樣設好了）。';
    case 'unknownSide': return '這一檔今天還沒有價格：第一筆成交只用來判斷在哪一邊，不會馬上響。';
    case 'waitingReference': return '還沒有今天的參考價：拿到之後才開始判斷漲跌幅。';
    case 'noPushDevice': return '還沒有一台裝置開啟通知，觸發時只看得到紀錄：到「設定」按「開啟通知」。';
  }
}

/** 拒絕的原因寫給人看的。 */
export function rejectText(code: string): string {
  switch (code) {
    case 'offline': return '沒有連上伺服器，等連上再設。';
    case 'noReply': return '伺服器沒有回應，等一下再試（重送不會設兩條）。';
    case 'badValue': return '價位不對：價格要大於 0；漲跌幅在 0.01% 到 99% 之間。';
    case 'badInstrument': return '找不到這一檔。';
    case 'tooManyAlerts': return '提醒太多了（最多 200 條）：先刪掉用不到的。';
    case 'tooManyInstruments': return '設了提醒的股票太多，即時行情的額度不夠：這一檔設不了，先刪掉別檔的提醒。';
    case 'staleRevision': return '另一台裝置剛改過這條提醒：關掉再打開一次，看到的就是最新的。';
    case 'unknownAlert': return '這條提醒已經被刪掉了。';
    default: return '沒有設好，再試一次。';
  }
}
