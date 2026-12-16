// 面板放不放得進這一檔（說明書的 hideFor，D-011：五檔、分價、逐筆遇到指數不顯示）：版面藏起手機的分頁、電腦的標籤用。純計算。

/** hideFor 是說明書寫的商品種類；kind 是這一檔的種類，還不知道（商品清單還沒拿到）時當成放得進。 */
export function appliesTo(hideFor: readonly string[] | undefined, kind: string | undefined): boolean {
  return !(kind !== undefined && hideFor?.includes(kind));
}
