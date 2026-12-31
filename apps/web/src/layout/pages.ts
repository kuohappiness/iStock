// 哪幾頁列在頂端、網址是哪一頁：不碰畫面，測試直接用（tests/pages.test.ts）。放進主畫面的那一段在 page.ts。
interface Listed { id: string; module: string; devices: readonly string[]; hidden?: boolean }

const PREFIX = '#/page/';
export const pageHash = (page: Pick<Listed, 'id'>): string => `${PREFIX}${page.id}`;
export const pageOf = <T extends Pick<Listed, 'id'>>(hash: string, pages: readonly T[]): T | undefined => (hash.startsWith(PREFIX) ? pages.find((p) => p.id === hash.slice(PREFIX.length)) : undefined);

interface Now { form: 'desk' | 'landscape' | 'portrait' | 'phone'; hasAccount: boolean; readsAccount: (module: string) => boolean }
/** 頂端一行要列哪幾頁：還沒公開的（hidden）、這種畫面還沒有的、讀不到帳務的不列。 */
export const listedPages = <T extends Listed>(pages: readonly T[], now: Now): T[] => usable(pages, now).filter((p) => !p.hidden);
/** 還沒公開、先試用的：列在設定頁最下面（加到主畫面的 App 不能打網址）。公開之後就到頂端去，這裡自己不見。 */
export const trialPages = <T extends Listed>(pages: readonly T[], now: Now): T[] => usable(pages, now).filter((p) => p.hidden);
function usable<T extends Listed>(pages: readonly T[], now: Now): T[] {
  const device = now.form === 'phone' ? 'phone' : now.form === 'portrait' ? 'tablet' : 'desktop';
  return pages.filter((p) => p.devices.includes(device) && (now.hasAccount || !now.readsAccount(p.module)));
}
