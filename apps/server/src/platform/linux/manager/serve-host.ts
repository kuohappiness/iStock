// 從 Tailscale 容器寫的狀態檔看這台的私人網址（docs/tasks/linux-host.md 3.1）。
import { join } from 'node:path';
import { SERVE_STATUS_FILE } from '../../shared.ts';
import { parseObject, readUntrusted } from './files.ts';

/** 轉送給伺服器的埠、給管家（控制面板）的埠。 */
export const SERVER_PORT = 443;
export const PANEL_PORT = 8443;

/** 狀態檔裡這個埠的主機名稱；還沒設好、不只一個是 undefined。伺服器存的時候還會再查一次格式。 */
export function privateHostFrom(text: string | undefined, port = SERVER_PORT): string | undefined {
  const web = parseObject(text)?.Web;
  if (typeof web !== 'object' || web === null) return undefined;
  const hosts = Object.keys(web).flatMap((key) => /^([a-z0-9-]+(?:\.[a-z0-9-]+)+):(\d+)$/.exec(key)?.slice(1) ?? []);
  const found = hosts.filter((_, i) => i % 2 === 0 && hosts[i + 1] === String(port));
  return found.length === 1 ? found[0] : undefined;
}

export const NOT_SERVING = 'Tailscale 還沒登入或轉送還沒設好：看 istock-tailscale 的記錄';
export const privateHost = (serveStatusDir: string, port: number): string | undefined => privateHostFrom(readUntrusted(join(serveStatusDir, SERVE_STATUS_FILE), 256 * 1024), port);
