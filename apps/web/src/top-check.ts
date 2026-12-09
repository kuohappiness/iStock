// 關於頁的「頂端檢查」（iPhone 主畫面 App 頂端模糊，2026-12-09）：雲端的瀏覽器模擬不出 iOS 主畫面 App 的頂端，
// 實機上量幾個數字，分辨是哪一種情況，讓使用者看一眼就知道下一步：
// - 內容延伸到狀態列底下（狀態列的安全區域大於 0，或直放時網頁高度等於整個螢幕）：看起來是主畫面圖示記著加入當時的
//   狀態列設定，iOS 會一直蓋模糊，CSS 擋不掉，只能刪掉圖示、重新加入主畫面換成新設定（https://github.com/rexdotsh/ios-pwa-top-blur）。
// - 內容從狀態列下面開始、頂端正中間往下 4 像素點到同色窄條：擺法符合 WebKit 的條件，還糊就要換方向。
// - 點到的不是窄條：寫出點到什麼，照著改。
// - iPhone 橫放時狀態列藏起來，延伸不延伸安全區域都是 0：不下判斷，請使用者直放再看。

export interface TopHit { strip: boolean; label: string; position: string; color: string }
export interface TopFacts {
  standalone: boolean;
  /** 狀態列的安全區域（CSS 像素） */
  insetTop: number;
  /** 網頁的高度與整個螢幕的高度（CSS 像素） */
  innerHeight: number;
  screenHeight: number;
  portrait: boolean;
  /** 目前這一頁寫的狀態列設定（主畫面圖示記的是加入當時那一頁的） */
  statusBarStyle: string | null;
  hit: TopHit | null;
}
export interface TopVerdict { kind: 'browser' | 'under-status-bar' | 'landscape' | 'rule-met' | 'not-strip'; text: string }

export function topVerdict(f: TopFacts): TopVerdict {
  if (!f.standalone) return { kind: 'browser', text: '不是從主畫面打開的，這裡看不出主畫面 App 的頂端設定。' };
  if (f.insetTop > 0 || (f.portrait && f.innerHeight >= f.screenHeight)) {
    return { kind: 'under-status-bar', text: '內容延伸到狀態列底下：看起來是主畫面圖示記著舊的狀態列設定，這時 iOS 會一直在頂端蓋模糊、網頁擋不掉。要刪掉主畫面的圖示、從 Safari 重新加入主畫面才會換成新設定。' };
  }
  if (!f.portrait) return { kind: 'landscape', text: '橫放時看不出來，請直放再打開這一頁。' };
  if (f.hit?.strip) return { kind: 'rule-met', text: '內容從狀態列下面開始，頂端也點到同色的窄條：擺法符合 iOS 不模糊的條件。' };
  return { kind: 'not-strip', text: `頂端正中間點到的不是同色的窄條（${f.hit ? `${f.hit.label}，${f.hit.position}` : '什麼都沒點到'}）。` };
}
