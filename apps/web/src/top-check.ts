// 關於頁的「頂端檢查」（iPhone 主畫面 App 頂端模糊，2026-12-09）：雲端的瀏覽器模擬不出 iOS 主畫面 App 的頂端，
// 實機上量三個數字，分辨是哪一種情況，讓使用者看一眼就知道下一步：
// - 內容延伸到狀態列底下（狀態列的安全區域大於 0）：主畫面圖示記著加入當時的狀態列設定，iOS 會一直蓋模糊，
//   CSS 擋不掉，只能刪掉圖示、重新加入主畫面換成新設定（https://github.com/rexdotsh/ios-pwa-top-blur）。
// - 內容從狀態列下面開始、頂端正中間往下 4 像素點到同色窄條：WebKit 的條件都符合，還糊就要換方向。
// - 點到的不是窄條：寫出點到什麼，照著改。

export interface TopHit { strip: boolean; label: string; position: string; color: string }
export interface TopFacts { standalone: boolean; insetTop: number; hit: TopHit | null }
export interface TopVerdict { kind: 'browser' | 'under-status-bar' | 'rule-met' | 'not-strip'; text: string }

export function topVerdict(f: TopFacts): TopVerdict {
  if (!f.standalone) return { kind: 'browser', text: '不是從主畫面打開的，這裡看不出主畫面 App 的頂端設定。' };
  if (f.insetTop > 0) {
    return { kind: 'under-status-bar', text: '內容延伸到狀態列底下：主畫面圖示記著舊的狀態列設定，iOS 會一直在頂端蓋模糊。要刪掉主畫面的圖示、從 Safari 重新加入主畫面才會換成新設定。' };
  }
  if (f.hit?.strip) return { kind: 'rule-met', text: '內容從狀態列下面開始，頂端也點到同色的窄條：iOS 不模糊的條件都符合。' };
  return { kind: 'not-strip', text: `頂端正中間點到的不是同色的窄條（${f.hit ? `${f.hit.label}，${f.hit.position}` : '什麼都沒點到'}）。` };
}
