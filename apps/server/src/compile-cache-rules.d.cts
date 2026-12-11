// compile-cache-rules.cjs 的型別（那個檔是一般的 JS，給 --require 在 main.ts 之前載入）。
/** 給存放位置的參數。 */
export declare const CACHE_FLAG: '--compile-cache-dir';
/** 照參數找存的位置：能用才回傳（不建立）；自我檢查不回傳。 */
export declare function cacheDirFor(argv: readonly string[]): string | undefined;
/** Node 已經開了（active 是實際用的版本資料夾）：對不上回傳原因，沒開或對得上是 undefined。 */
export declare function checkActive(argv: readonly string[], active: string | undefined): string | undefined;
/** 開；回傳用的資料夾，沒開是 undefined。 */
export declare function enable(argv: readonly string[], env: Record<string, string | undefined>): string | undefined;
