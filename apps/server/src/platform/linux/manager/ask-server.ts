// 從管家這一邊問伺服器：給裝置的 socket 有沒有回答；其他的連上它的管理通道（docs/tasks/skeleton.md 4b），做完就關。
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { connectAdmin } from '../../../admin/client.ts';
import { adminKeyFile } from '../../../admin/channel.ts';
import { BAR_TIME_EDGES } from '../../../net/bar-times.ts';
import { currentPlatform } from '../../index.ts';
import { ActionError } from './action-error.ts';
import { NOT_SERVING, privateHost, SERVER_PORT } from './serve-host.ts';

export type Ask = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export async function askServer<T>(dataDir: string, work: (ask: Ask) => Promise<T>): Promise<T> {
  let client;
  try {
    client = await connectAdmin(currentPlatform().adminEndpoint(dataDir), Buffer.from(readFileSync(adminKeyFile(dataDir), 'utf8').trim(), 'hex'));
  } catch { throw new ActionError('server-off', '伺服器沒有開著，或還沒好：開好了再試'); }
  try { return await work((cmd, args) => client.call(cmd, args)); } finally { client.close(); }
}

/** 真的問伺服器一次；回什麼都算有在服務（沒帶對的網址是 421）。只連上不算：程式停住時 socket 也連得上。 */
export function answering(path: string, limitMs = 10_000): Promise<boolean> {
  return new Promise((resolve) => {
    const asked = request({ socketPath: path, path: '/', timeout: limitMs }, (response) => { response.destroy(); resolve(true); });
    asked.once('error', () => { resolve(false); });
    asked.once('timeout', () => { asked.destroy(); resolve(false); });
    asked.end();
  });
}

/** K 線準備多久的計數（net/bar-times.ts）；伺服器沒回答、答的看不懂是 undefined。 */
export async function askBarTimes(dataDir: string, limitMs = 5000): Promise<number[] | undefined> {
  const answer = await askServer(dataDir, (ask) => Promise.race([ask('bar-times'), new Promise((resolve) => { setTimeout(resolve, limitMs).unref(); })])).catch(() => undefined);
  return Array.isArray(answer) && answer.length === BAR_TIME_EDGES.length + 1 && answer.every((n) => Number.isSafeInteger(n) && n >= 0) ? answer as number[] : undefined;
}

/** 產生裝置的配對碼，順便把私人網址設給伺服器，不用使用者自己輸入。 */
export async function pairDevice(dataDir: string, serveStatusDir: string): Promise<{ host: string; code: string }> {
  const host = privateHost(serveStatusDir, SERVER_PORT);
  if (!host) throw new ActionError('not-serving', NOT_SERVING);
  return askServer(dataDir, async (call) => {
    await call('set-host', { host });
    const { code } = await call('pair') as { code: string };
    return { host, code };
  });
}
