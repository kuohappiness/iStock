// 另一台電腦說它在用（docs/tasks/linux-host.md 3.5〈不同時開兩份〉）：那一邊開著的期間每 30 秒來說一次，這一邊就待命。
// 主機停電回來時先等 90 秒（switch.ts 的 boot），這段時間說了就不會開。
import { ActionError } from './action-error.ts';
import type { Switch } from './switch.ts';

/** 多久沒說就當成不用了：漏掉兩次還算在用。 */
export const IN_USE_MS = 90_000;

export interface InUse {
  /** true：我在用；false：我停好了。generation：那一邊的資料是第幾代。 */
  say(using: boolean, generation: number): Promise<void>;
  /** 那一邊還在用嗎。 */
  readonly now: boolean;
}

/** 建的時候就把「另一台在用就不開」接到開關上：面板、終端機按開始都擋得到。 */
export function createInUse({ power, log, heard, tick = () => performance.now() }: { power: Pick<Switch, 'want' | 'server' | 'stop' | 'standby' | 'guard'>; log(text: string): void; /** 聽到另一台的資料是第幾代（host-data.ts 記下來）；回這一台是不是比較舊。 */ heard(generation: number): boolean; tick?: () => number }): InUse {
  let last: number | undefined;
  const now = () => last !== undefined && tick() - last < IN_USE_MS;
  power.guard(() => { if (now()) throw new ActionError('in-use', '另一台說它在用：先把那一邊停掉，過 1 分半再開'); });
  return {
    get now() { return now(); },
    async say(using, generation) {
      const older = heard(generation);
      last = using ? tick() : undefined;
      if (!using && !older) return;
      if (power.want === 'on') {
        log(using ? '另一台說它在用：待命' : '另一台的資料比較新：待命');
        await power.standby();
      } else if (power.server.state !== 'off') {
        // 正在停，或上一次沒停成：真的停好了才回答。使用者按停止的不改成待命。
        await (power.want === 'off' ? power.stop() : power.standby());
      }
    },
  };
}
