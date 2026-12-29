// istock-admin doctor 印出來的樣子與結束代碼（server.ts 的 doctor 回每一項；admin-cli.ts 照這裡印）。
// 伺服器剛啟動、對裝置的連線還沒開時，查不了的項目是「還在啟動」：不算通過，也不算沒通過（骨架回顧改善 15）。

/** 伺服器還在啟動時，那幾項的說明。 */
export const STARTING_DETAIL = '伺服器還在啟動（登入來源、載入商品清單），對裝置的連線還沒開：等一兩分鐘再跑一次 doctor；過了幾分鐘還是這樣，看 istock-admin status 的商品清單、istock-admin source 與伺服器的 log';

/** doctor 的一項：伺服器還在啟動、查不了的項目帶 pending（不算通過，也不算沒通過）。 */
export interface DoctorCheck { name: string; ok: boolean; detail: string; pending?: boolean }

/** 還在啟動、對裝置的連線還沒開時，查不了的那幾項。 */
const PENDING = { ok: false, pending: true, detail: STARTING_DETAIL } as const;
type Checked = Pick<DoctorCheck, 'ok' | 'detail'>;

/** 對裝置的連線開在 TCP 埠上（一般部署）：兩項看同一份位址；address 是伺服器現在聽的位址，還沒開是 undefined。 */
export async function portEntrance(address: { address: string; port: number } | undefined, lanUnreachable: (port: number) => Promise<Checked>): Promise<[DoctorCheck, DoctorCheck]> {
  return [
    { name: '從這台電腦的區網與私人網路位址連不上伺服器（只有 tailscale serve 轉得進來）', ...(address ? await lanUnreachable(address.port) : PENDING) },
    { name: '對裝置的連線只聽 127.0.0.1', ...(address ? { ok: address.address === '127.0.0.1', detail: '' } : PENDING) },
  ];
}

/** 對裝置的連線開在 Unix socket 上（Linux 部署，docs/tasks/linux-host.md 1b）；listening 是 server.address()，還沒開是 undefined 或 null。 */
export function socketEntrance(listening: unknown, socket: { path: string; check(): Checked; noTcp(): Checked }): [DoctorCheck, DoctorCheck] {
  return [
    { name: '對裝置的連線只開 Unix socket，只有自己和轉接的群組連得到', ...(!listening ? PENDING : listening === socket.path ? socket.check() : { ok: false, detail: '聽的不是設定的 socket' }) },
    { name: '伺服器沒有聽任何 TCP 埠', ...socket.noTcp() },
  ];
}

/** doctor 印的每一行：每項「通過／沒通過／還在啟動」，最後一行是總結。 */
export function doctorLines(checks: DoctorCheck[]): string[] {
  const lines = checks.map((r) => `${r.pending ? '還在啟動' : r.ok ? '通過' : '沒通過'}｜${r.name}${r.detail ? `｜${r.detail}` : ''}`);
  const failed = checks.filter((r) => !r.ok && !r.pending).length;
  const pending = checks.filter((r) => r.pending).length;
  if (failed) lines.push(`沒通過：${failed} 項${pending ? `（另外 ${pending} 項要等伺服器啟動好才查得了）` : ''}`);
  else if (pending) lines.push(`還沒查完：${pending} 項要等伺服器啟動好才查得了，等一兩分鐘再跑一次 doctor（其他 ${checks.length - pending} 項通過）`);
  else lines.push(`全部通過：${checks.length} 項`);
  return lines;
}

/** doctor 的結束代碼：有沒通過的是 1；沒有、但有項目要等伺服器啟動好才查得了是 3；全部通過是 0。 */
export function doctorExit(checks: DoctorCheck[]): number {
  if (checks.some((r) => !r.ok && !r.pending)) return 1;
  return checks.some((r) => r.pending) ? 3 : 0;
}
