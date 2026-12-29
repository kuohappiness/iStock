// 從管家這一邊問伺服器：連上它的管理通道（docs/tasks/skeleton.md 4b），做完就關。
import { readFileSync } from 'node:fs';
import { connectAdmin } from '../../../admin/client.ts';
import { adminKeyFile } from '../../../admin/channel.ts';
import { BAR_TIME_EDGES } from '../../../net/bar-times.ts';
import { currentPlatform } from '../../index.ts';

export type Ask = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export async function askServer<T>(dataDir: string, work: (ask: Ask) => Promise<T>): Promise<T> {
  let client;
  try {
    client = await connectAdmin(currentPlatform().adminEndpoint(dataDir), Buffer.from(readFileSync(adminKeyFile(dataDir), 'utf8').trim(), 'hex'));
  } catch { throw new Error('伺服器還沒好：用 ./istock status 看，好了再試'); }
  try { return await work((cmd, args) => client.call(cmd, args)); } finally { client.close(); }
}

/** K 線準備多久的計數（net/bar-times.ts）；伺服器沒回答、答的看不懂是 undefined。 */
export async function askBarTimes(dataDir: string, limitMs = 5000): Promise<number[] | undefined> {
  const answer = await askServer(dataDir, (ask) => Promise.race([ask('bar-times'), new Promise((resolve) => { setTimeout(resolve, limitMs).unref(); })])).catch(() => undefined);
  return Array.isArray(answer) && answer.length === BAR_TIME_EDGES.length + 1 && answer.every((n) => Number.isSafeInteger(n) && n >= 0) ? answer as number[] : undefined;
}
