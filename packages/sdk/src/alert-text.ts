// 到價提醒寫給人看的話（第一批 4d）：設提醒的視窗與提醒面板共用一份，兩邊寫的不會不一樣。純計算，不碰 DOM。
import type { AlertNote } from '@istock/model';

/** 伺服器的提示寫給人看的。 */
export function noteText(note: AlertNote, aligned?: string): string {
  switch (note) {
    case 'aligned': return aligned ? `價位對不齊升降單位，存成 ${aligned}。` : '價位對不齊升降單位，存成最近的一檔。';
    case 'unreachable': return '這個價位超出今天的漲跌停，今天碰不到（照樣設好了）。';
    case 'unknownSide': return '這一檔今天還沒有價格：第一筆成交只用來判斷在哪一邊，不會馬上響。';
    case 'waitingReference': return '還沒有今天的參考價：拿到之後才開始判斷漲跌幅。';
    case 'waitingOpen': return '今天還沒有成交：第一筆成交定出當天的最高、最低之後才開始判斷。';
    case 'noPushDevice': return '還沒有一台裝置開啟通知，觸發時只看得到紀錄：到「設定」按「開啟通知」。';
  }
}

/** 拒絕的原因寫給人看的。 */
export function rejectText(code: string): string {
  switch (code) {
    case 'offline': return '沒有連上伺服器，等連上再試。';
    // 同一個指令再按一次用同一個 op_id 重送，伺服器照第一次的結果回（第一批 4d 審查 M3）。
    case 'noReply': return '伺服器沒有回應：可能已經改好了，再按一次不會重複。';
    case 'badValue': return '價位不對：價格要大於 0；漲跌幅在 0.01% 到 99% 之間；破當日低、過當日高不用填價位。';
    case 'badInstrument': return '找不到這一檔。';
    case 'tooManyAlerts': return '提醒太多了（最多 200 條）：先刪掉用不到的。';
    case 'tooManyInstruments': return '設了提醒的股票太多，即時行情的額度不夠：這一檔設不了，先刪掉別檔的提醒。';
    case 'staleRevision': return '另一台裝置剛改過這條提醒：已經換成最新的，看一下再按一次。';
    case 'unknownAlert': return '這條提醒已經被刪掉了。';
    case 'alertExists': return '這條提醒剛剛已經設好了。';
    case 'alreadyMet': return '現在已經是這個價位：要先離開再回來才會響。';
    default: return '沒有改成，再試一次。';
  }
}
