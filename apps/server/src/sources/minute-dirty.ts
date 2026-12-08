// 1 分 K「要重出」的月份（docs/tasks/minute-kbars.md 3.7）：收集寫過的月份記在設定裡，K 棒資料模組的匯出照它重出那個月的檔。
// 收集和匯出在同一個伺服器裡、各自非同步讀改寫同一個設定：排成一個接一個做，不會互相蓋掉。
import type { Storage } from '../storage/storage.ts';

export const DIRTY_SETTING = 'kbars.minuteDirty';

let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
};

const read = async (storage: Pick<Storage, 'getSetting'>): Promise<string[]> => {
  try {
    const value = JSON.parse((await storage.getSetting(DIRTY_SETTING)) ?? '[]') as unknown;
    return Array.isArray(value) ? value.filter((m): m is string => typeof m === 'string' && /^\d{4}-\d{2}$/.test(m)) : [];
  } catch { return []; }
};

/** 記下這幾個月（YYYY-MM）要重出。 */
export const markMinuteDirty = (storage: Pick<Storage, 'getSetting' | 'setSetting'>, months: readonly string[]) => serial(async () => {
  const set = new Set([...(await read(storage)), ...months.filter((m) => /^\d{4}-\d{2}$/.test(m))]);
  await storage.setSetting(DIRTY_SETTING, JSON.stringify([...set].sort()));
});

/** 要重出的月份（照順序）。 */
export const minuteDirty = (storage: Pick<Storage, 'getSetting'>) => serial(() => read(storage));

/** 這幾個月出好了，從清單拿掉。收集與匯出不同時跑（各自看對方 busy），出檔時讀到的就是全部。 */
export const clearMinuteDirty = (storage: Pick<Storage, 'getSetting' | 'setSetting'>, months: readonly string[]) => serial(async () => {
  const done = new Set(months);
  const left = (await read(storage)).filter((m) => !done.has(m));
  await storage.setSetting(DIRTY_SETTING, left.length ? JSON.stringify(left) : undefined);
});
