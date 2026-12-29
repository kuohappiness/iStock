// 一次性的配對碼：裝置配對（devices.ts）與 Linux 主機的控制面板配對（platform/linux/manager/panel-keys.ts）共用。
// 8 個字，只用不會看錯的英文字母與數字；同時只有一組有效，產生新的就作廢舊的；用過、過期、輸錯太多次都作廢。
// 只用 Node 內建的模組：管家在外部套件裝好之前就要用。
import { randomInt, timingSafeEqual } from 'node:crypto';

/** 不會看錯的字：拿掉 0 O 1 I L。 */
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const CODE_LENGTH = 8;
/** 💡 輸錯幾次作廢。 */
export const MAX_CODE_FAILURES = 5;

export type CodeCheck = { ok: true } | { ok: false; reason: 'none' | 'expired' } | { ok: false; reason: 'wrong'; failures: number; voided: boolean };

export interface PairingCodes {
  create(): { code: string; expiresAt: number };
  /** 對了就用掉。 */
  use(input: unknown): CodeCheck;
  clear(): void;
  /** 現在這一組（給 log 遮蔽用）；過期的也算，直到有人來用或產生新的。 */
  readonly current: string | undefined;
}

/** now 與 ttl 的單位由呼叫的人定，兩個一樣就好。 */
export function createPairingCodes({ now, ttl, maxFailures = MAX_CODE_FAILURES }: { now(): number; ttl: number; maxFailures?: number }): PairingCodes {
  let live: { value: string; expiresAt: number; failures: number } | undefined;
  return {
    create() {
      let value = '';
      for (let i = 0; i < CODE_LENGTH; i++) value += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      live = { value, expiresAt: now() + ttl, failures: 0 };
      return { code: value, expiresAt: live.expiresAt };
    },
    use(input) {
      if (!live) return { ok: false, reason: 'none' };
      if (now() >= live.expiresAt) { live = undefined; return { ok: false, reason: 'expired' }; }
      const given = Buffer.from(typeof input === 'string' ? input.trim().toUpperCase().slice(0, 64) : '', 'utf8');
      const expected = Buffer.from(live.value, 'utf8');
      if (given.length === expected.length && timingSafeEqual(given, expected)) { live = undefined; return { ok: true }; }
      const failures = ++live.failures;
      const voided = failures >= maxFailures;
      if (voided) live = undefined;
      return { ok: false, reason: 'wrong', failures, voided };
    },
    clear() { live = undefined; },
    get current() { return live?.value; },
  };
}
