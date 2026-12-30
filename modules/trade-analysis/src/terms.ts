// 專有名詞的說明（使用者 2026-12-30：每個專業名稱滑鼠停上去都要有說明）：同樣的字在哪一頁都讀這裡。
// plain 白話；how 怎麼算；yours 你的數字（算不出來時不寫）；amount 例子裡有金額，遮住時不出現。算法以 docs/tasks/trade-analysis.md 3.4～3.9 為準。
import type { AnalysisReport, Figure } from '@istock/sdk';
import { pct, share } from './core.ts';
import type { Words } from './core.ts';

export interface Term { plain: string; how?: string; yours?: (a: AnalysisReport, words: Words) => string | undefined; amount?: true }
const with1 = (f: Figure, text: (n: number) => string): string | undefined => (f.value === null ? undefined : text(f.value));
const with2 = (a: Figure, b: Figure, text: (x: number, y: number) => string): string | undefined => (a.value === null || b.value === null ? undefined : text(a.value, b.value));

const LIST = {
  總損益: { plain: '這段期間整體賺或賠多少，還沒賣的也算進去。', how: '已實現＋未實現變動＋現金股利＋退還的股款。股利只算一次。' },
  已實現: { plain: '已經賣掉、確定入袋的賺賠。', how: '賣出金額 − 買進金額 − 手續費與稅。領過的股利另外算。' },
  未實現變動: { plain: '還抱著的股票，這段期間帳面上多了或少了多少。', how: '期末的未實現損益 − 期初的未實現損益。' },
  未實現損益: { plain: '現在全部賣掉會賺或賠多少，還沒真的入袋。', how: '收盤價 × 股數 − 買進成本。還沒扣賣出的費用。' },
  現金股利: { plain: '抱過除息日領到的現金，算在除息那天。', how: '除息日前一天的股數 × 每股股利。' },
  退還股款: { plain: '公司減資退回來的現金，算在恢復買賣那天。' },
  估算: { plain: '用官方公布的每股金額算的，還沒扣匯費與健保補充保費。', how: '可以在交易明細裡改成實收的金額。' },
  預計: { plain: '公司已經公告、還沒到除息日，日期和金額都可能再改。' },
  實收: { plain: '你自己填的入帳金額，之後重算不會蓋掉。' },
  推算: { plain: '券商只給手續費加稅的合計，這是照法定稅率拆出來的。' },
  時間加權報酬率: { plain: '只看選股的本事，不受加碼多少影響。', how: '每天的損益 ÷ 當天投入的市值，一天一天乘起來。不含戶頭裡的現金。', yours: ({ report: r }) => with1(r.returns.total, (n) => `投入的每 100 元變成 ${(100 + n * 100).toFixed(1)} 元。`) },
  最大回撤: { plain: '從最高點往下掉，最多掉了多少。看最難熬的一次有多痛。', how: '（最低點 − 之前的最高點）÷ 之前的最高點。', yours: ({ report: r }) => with1(r.drawdown.max, (n) => (n > 0 ? `曾經從高點掉了 ${share(n, 1)}。` : '這段期間沒有掉過。')) },
  夏普值: { plain: '每承擔一份上下跳動的風險，換到多少報酬。越高越划算，低於 0 代表不如放定存。', how: '（年化報酬 − 無風險利率 1.5%）÷ 年化波動率。', yours: ({ report: r }) => with1(r.returns.sharpe, (n) => `每 1 份波動換到 ${n.toFixed(2)} 份報酬。`) },
  勝率: { plain: '賺錢的段數佔全部幾成。勝率高不一定賺錢，要和盈虧比一起看。只算「交易」。', how: '賺錢的段數 ÷ 全部賣光的段數。', yours: ({ report: r }) => with1(r.episodes.stats.winRate, () => `${r.episodes.stats.count} 段裡賺了 ${r.episodes.stats.wins} 段。`) },
  盈虧比: { plain: '賺的時候平均賺多少，是賠的時候的幾倍。只算「交易」。', how: '平均獲利 ÷ 平均虧損。', yours: ({ report: r }) => with1(r.episodes.stats.payoff, (n) => `賺一次的錢，夠賠 ${n.toFixed(2)} 次。`) },
  獲利因子: { plain: '全部賺的錢是全部賠的錢的幾倍。大於 1 才是賺錢，剛好 1 是白忙一場。只算「交易」。', how: '獲利合計 ÷ 虧損合計。', yours: ({ report: r }) => with1(r.episodes.stats.profitFactor, (n) => `每賠掉 1 元，賺回 ${n.toFixed(2)} 元。`) },
  超額報酬: { plain: '比大盤多賺或少賺多少。', how: '你的時間加權報酬率 − 大盤（加權報酬指數，含股利）。', yours: ({ report: r }) => with2(r.returns.total, r.returns.market, (a, b) => `你 ${pct(a)}，大盤 ${pct(b)}。`) },
  年化波動率: { plain: '每天上下跳得多厲害，換算成一年。越大越顛簸。', how: '每日報酬率的標準差 × √245（一年約 245 個交易日）。' },
  獲利月份: { plain: '這段期間有幾個月是賺的。' },
  持股市值: { plain: '期末手上的股票，照收盤價值多少錢。' },
  手續費與稅: { plain: '買賣付給券商的手續費，加上賣出時的證交稅；融資、融券還有利息與借券費。', how: '有填折扣的，手續費照折扣後的算。' },
  最長回撤期間: { plain: '從高點掉下來，到再回到高點，最久熬了幾個交易日。', how: '還沒回到高點的，算到期間的最後一天。' },
  索提諾值: { plain: '和夏普值很像，但只把下跌算成風險，往上跳不扣分。', how: '（年化報酬 − 無風險利率 1.5%）÷ 只看下跌日的波動率。' },
  Beta: { plain: '大盤動 1% 時，你的股票大約動幾 %。大於 1 比大盤活潑，小於 1 比較穩。', how: '你和大盤每日報酬率的共變異數 ÷ 大盤的變異數。', yours: ({ report: r }) => with1(r.returns.beta, (n) => `大盤漲 1%，你大約${n < 0 ? '跌' : '漲'} ${Math.abs(n).toFixed(2)}%；跌的時候反過來。`) },
  最大單一持股: { plain: '期末佔比最大的那一檔，佔全部持股市值幾成。' },
  累計報酬率: { plain: '從期間的第一天到每一天，一共賺賠幾 %，和大盤比。' },
  每月損益: { plain: '每個月賺賠多少，看哪幾個月特別好或特別差。' },
  各檔貢獻: { plain: '總損益是哪幾檔賺來的、哪幾檔賠掉的。' },
  交易明細: { plain: '每一段的買賣、費用、股利與結果。' },
  回撤: { plain: '現在離之前的最高點掉了多少。0% 就是正在創新高。' },
  滾動波動率: { plain: '每天都往回看 60 個交易日算一次波動率，看最近是變穩還是變抖。' },
  持股集中度: { plain: '錢是不是集中在少數幾檔。越集中，一檔出事就越痛。' },
  最多投入: { plain: '這一段裡同時放進去最多的錢。報酬率就是除以這個數字。' },
  報酬率: { plain: '賺賠幾 %。一段的報酬率是損益 ÷ 最多投入；每月、全年的是時間加權報酬率。' },
  '最多賺到（MFE）': { plain: '這一段從買進到賣光，途中帳面最多賺到幾 %。', how: '最大有利變動（Maximum Favorable Excursion），用每天的收盤價看。' },
  '最多賠到（MAE）': { plain: '這一段從買進到賣光，途中帳面最多賠到幾 %。', how: '最大不利變動（Maximum Adverse Excursion），用每天的收盤價看。' },
  全部: { plain: '交易和長期持有都算。勝率、盈虧比、獲利因子一律只算「交易」。' },
  交易: { plain: '有買有賣的股票。沒有標成長期持有的都算這裡。' },
  長期持有: { plain: '你標成長期抱著的股票，另外看，不混進勝率裡。' },
  XIRR: { plain: '把每次投入的時間都算進去，平均一年賺幾 %。適合定期定額。', how: '從第一次買進起，每一筆買賣與股利照日期算出來的年化報酬率。' },
  同期投入大盤: { plain: '同樣的日子、同樣的錢拿去買大盤，平均一年會賺幾 %。', how: '賣出時照同樣的比例賣。' },
  投入成本: { plain: '現在還抱著的股票，當初一共花多少錢買，含手續費。' },
  累計現金股利: { plain: '從第一次買進到現在，一共領了多少現金股利。' },
  含息總報酬: { plain: '股價漲跌加上領過的股利，一共賺幾 %。', how: '從第一次買進到現在的損益（含股利）÷ 投入最多時的成本。' },
  成本殖利率: { plain: '用當初買的成本看，一年的股利有幾 %。抱越久、股利越高，這個數字越大。', how: '最近一年的現金股利 ÷ 投入成本。' },
  平均成本: { plain: '現在還抱著的，平均一股花多少錢買，含手續費。價格在它上面就是賺。', how: '分割、除權過的，換成現在的一股。' },
  打平價格: { plain: '賣在這個價格，扣掉賣出的手續費與稅之後剛好不賺不賠。不含領過的股利。' },
} satisfies Record<string, Term>;
export type TermName = keyof typeof LIST;
export const TERMS: Readonly<Record<TermName, Term>> = LIST;
