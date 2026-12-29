// 控制面板連主機用的小程式：面板（installer/istock-panel.ps1）連接過主機、或正要連接時才開，一直開著到面板關掉。
// 和面板用標準輸入輸出說話，一行一個 JSON（UTF-8）：
//   進來 {"id":1,"cmd":"press","args":{…}}；出去 {"id":1,"ok":true,"result":…} 或 {"id":1,"ok":false,"code":"…","error":"…"}，
//   還有自己送的 {"event":"view","view":…}（要畫的樣子，變了才送）。叫得到什麼列在 panel-host/panel.mjs。
// 面板關掉（標準輸入結束）時，換到一半的先做完才結束。鑰匙、金鑰的值、網址都不印。
// 用法：node tools/panel-host.mjs [--service <名稱>]
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { TICK_MS } from './panel-host/helper.mjs';
import { capture, createLocal } from './panel-host/local.mjs';
import { createPanel } from './panel-host/panel.mjs';
import { openStore, placesFor } from './panel-host/store.mjs';
import { SERVICE_NAME } from './windows-service.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 把 input 一行一行交給 helper；input 結束、手上的事都做完才回來。 */
export async function serve({ input, write, create, everyMs = TICK_MS }) {
  /** 上次送的樣子。 */
  let last;
  const helper = create((event) => {
    const line = JSON.stringify(event);
    if (event.event === 'view') { if (line === last) return; last = line; }
    write(line);
  });
  await helper.load();
  // 看一次沒看成（例如讀不到檔）下次再看，不能讓整個程式結束。
  const look = () => { helper.tick().catch(() => {}); };
  const timer = setInterval(look, everyMs);
  look();
  const working = new Set();
  const answer = async (line) => {
    let asked;
    // Windows PowerShell 5.1 開的標準輸入，第一行前面可能多一個 BOM，JSON.parse 不收。
    try { asked = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { return; }
    const { id, cmd, args } = asked ?? {};
    if (!Number.isSafeInteger(id)) return;
    write(JSON.stringify({ id, ...await helper.run(cmd, args) }));
  };
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const work = answer(line).finally(() => { working.delete(work); });
    working.add(work);
  }
  clearInterval(timer);
  await Promise.all(working);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const at = process.argv.indexOf('--service');
  const service = at > 0 ? process.argv[at + 1] : 'istock';
  if (!SERVICE_NAME.test(service ?? '')) process.exit(1);
  const { file, folder } = placesFor(service, process.env);
  const store = openStore({ file });
  // 面板先不見了：寫不出去不算錯，手上的照樣做完。
  process.stdout.on('error', () => {});
  await serve({
    input: process.stdin, write: (line) => { process.stdout.write(`${line}\n`); },
    create: (emit) => createPanel({ store, folder, repo: REPO, capture, emit, local: createLocal({ service, folder }) }),
  });
  process.exit(0);
}
