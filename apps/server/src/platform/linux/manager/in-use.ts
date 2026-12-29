// 另一台電腦說它在用（docs/tasks/linux-host.md 3.5〈不同時開兩份〉）：那一邊開著的期間每 30 秒來說一次，這一邊就待命。
// 主機停電回來時先等 90 秒（switch.ts 的 boot），這段時間說了就不會開。
import { ActionError } from './action-error.ts';
import type { Switch } from './switch.ts';

/** 多久沒說就當成不用了：漏掉兩次還算在用。 */
export const IN_USE_MS = 90_000;

export interface InUse {
  /** true：我在用；false：我停好了。 */
  say(using: boolean): Promise<void>;
  /** 那一邊還在用嗎。 */
  readonly now: boolean;
  /** 要開伺服器之前問：那一邊還在用就丟出原因。 */
  check(): void;
}

export function createInUse({ power, log, tick = () => performance.now() }: { power: Pick<Switch, 'want' | 'standby'>; log(text: string): void; tick?: () => number }): InUse {
  let last: number | undefined;
  const now = () => last !== undefined && tick() - last < IN_USE_MS;
  return {
    get now() { return now(); },
    async say(using) {
      if (!using) { last = undefined; return; }
      last = tick();
      // 本來就關著、待命的不動。
      if (power.want !== 'on') return;
      log('另一台說它在用：待命');
      await power.standby();
    },
    check() { if (now()) throw new ActionError('in-use', '另一台說它在用：先把那一邊停掉，過 1 分半再開'); },
  };
}
