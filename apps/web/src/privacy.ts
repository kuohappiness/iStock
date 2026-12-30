// 隱私模式（docs/tasks/accounting.md 第 3 段 3b 第 4 點）：遮不遮金額整台裝置一個開關，帳務的模組從 AccountAccess.privacy 看（只能看），
// 只有外殼的眼睛圖示（privacy-eye.ts）能切。
// - 自動遮上（預設開，設定頁可以關）：打開 App、進背景、回到前景時都先遮。進背景就遮，切換 App 的縮圖才不會露出金額，
//   回來時也不會先閃一下；回前景再遮一次，補進背景那一刻沒來得及跑的。
// - 關掉自動遮上時，下次打開照上次的樣子；不知道上次是什麼就先遮。
// - 開著好幾個分頁、視窗：在一個遮上，別的也遮上；打開時，在背景的不跟著打開（回到它時自動遮上，不會先閃出來）。
import type { PrivacyAccess } from '@istock/sdk';

const MASKED_KEY = 'istock.privacy.masked'; // leak-ok: 開關的儲存名稱，不是金鑰
const AUTO_KEY = 'istock.privacy.auto'; // leak-ok: 開關的儲存名稱，不是金鑰

/** onChange 在遮不遮、自動遮上開不開變了時都叫。 */
export interface Privacy extends PrivacyAccess {
  toggle(): void;
  /** 自動遮上開著嗎。 */
  auto(): boolean;
  setAuto(on: boolean): void;
}
/** 瀏覽器給的（app.ts）：測試換成假的。 */
export interface PrivacyEnv {
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  hidden(): boolean;
  /** 進背景、回前景、頁面收起來時叫。 */
  onVisibility(fn: () => void): void;
  /** 別的分頁改了 localStorage。 */
  onStorage(fn: (key: string | null) => void): void;
}

export function createPrivacy(env: PrivacyEnv): Privacy {
  const read = (key: string) => { try { return env.storage?.getItem(key) ?? null; } catch { return null; } };
  const write = (key: string, value: string) => { try { env.storage?.setItem(key, value); return env.storage !== undefined; } catch { return false; /* 存不了也照常 */ } };
  let auto = read(AUTO_KEY) !== '0';
  /** 自動遮上存得起來：之後讀不到就是被清掉了，回到預設（開）。 */
  let kept = read(AUTO_KEY) !== null;
  let masked = auto || read(MASKED_KEY) !== '0';
  const listeners = new Set<() => void>();
  const set = (next: boolean) => {
    if (next === masked) return;
    masked = next;
    tell();
  };
  const setAuto = (next: boolean) => {
    if (next === auto) return;
    auto = next;
    tell();
  };
  const tell = () => {
    for (const fn of [...listeners]) try { fn(); } catch (error) { console.error('遮住金額的通知丟錯', error instanceof Error ? error.name : ''); }
  };
  env.onVisibility(() => {
    // 凍結的分頁收不到別的分頁改了什麼：回來時自己再讀一次（存不了的瀏覽器讀不到，照記憶體裡的）
    const stored = read(AUTO_KEY);
    if (stored !== null || kept) setAuto(stored !== '0');
    if (auto || read(MASKED_KEY) === '1') set(true);
  });
  env.onStorage((key) => {
    if (key === AUTO_KEY || key === null) setAuto(read(AUTO_KEY) !== '0');
    if (key !== MASKED_KEY) return;
    if (read(MASKED_KEY) === '1') set(true);
    else if (!(auto && env.hidden())) set(false);
  });
  return {
    masked: () => masked,
    onChange(listener) { const fn = () => listener(); listeners.add(fn); return () => { listeners.delete(fn); }; },
    toggle() { write(MASKED_KEY, masked ? '0' : '1'); set(!masked); },
    auto: () => auto,
    // 自動遮上的沒有存；關掉時先存現在的樣子，下次打開才不會變成打開的
    setAuto(on) { if (!on) write(MASKED_KEY, masked ? '1' : '0'); kept = write(AUTO_KEY, on ? '1' : '0'); setAuto(on); },
  };
}
