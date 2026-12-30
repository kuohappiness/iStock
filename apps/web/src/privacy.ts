// 隱私模式（docs/tasks/accounting.md 第 3 段 3b 第 4 點）：遮不遮金額整台裝置一個開關，帳務的模組從 AccountAccess.privacy 看（只能看），
// 只有外殼的眼睛圖示（privacy-eye.ts）能切。
// - 預設不遮；按眼睛遮上的會記住，下次打開還是遮著。
// - 自動遮上（預設關，設定頁可以開）：打開 App、進背景、回到前景時都先遮。進背景就遮，切換 App 的縮圖才不會露出金額，
//   回來時也不會先閃一下；回前景再遮一次，補進背景那一刻沒來得及跑的。
// - 開著好幾個分頁、視窗：在一個遮上，別的也遮上；打開時也跟著打開；自動遮上開著時，在背景的不跟著打開。別的分頁撤銷配對、清掉資料時，遮著的不會自己打開。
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
  let auto = read(AUTO_KEY) === '1';
  /** 自動遮上存得起來：之後讀不到就是被清掉了，回到預設（關）；現在遮著的照樣遮著。 */
  let kept = read(AUTO_KEY) !== null;
  let masked = auto || read(MASKED_KEY) === '1';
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
    if (stored !== null || kept) setAuto(stored === '1');
    if (auto || read(MASKED_KEY) === '1') set(true);
  });
  env.onStorage((key) => {
    if (key === AUTO_KEY || key === null) setAuto(read(AUTO_KEY) === '1');
    if (key !== MASKED_KEY) return;
    const stored = read(MASKED_KEY);
    if (stored === '1') set(true);
    // 被刪掉的（撤銷配對時一個一個刪）不算打開
    else if (stored === '0' && !(auto && env.hidden())) set(false);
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
