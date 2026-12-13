// 自選股的即時名額（docs/tasks/watchlist-editing.md 第 2 段）：伺服器與網頁 App 共用的值。
import type { GroupLive } from './protocol.ts';

/** 群組的即時設定的三個值（設定畫面的順序）。 */
export const GROUP_LIVES: readonly GroupLive[] = ['auto', 'always', 'snapshot'];

export const isGroupLive = (value: unknown): value is GroupLive => typeof value === 'string' && (GROUP_LIVES as readonly string[]).includes(value);

/**
 * 💡 一條連線用 watchlist 的用途最多收幾檔的快照（正在看的群組加起來）：兩組滿的群組（每組 500 檔）。
 * 一則訊息最多 200 檔（SessionLimits.maxInstruments），裝置分批送；超過這個數的那幾檔只有開 App、快照刷新時重拿的整份。
 */
export const WATCHLIST_STREAM_LIMIT = 1000;
