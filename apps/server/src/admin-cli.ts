// istock-admin：同一台電腦上管伺服器的指令（docs/tasks/skeleton.md 4b 第 2 點）。
// 經管理通道連到正在跑的伺服器：先確認對方是真的伺服器（互相確認），才送任何東西。
// - 金鑰與私人網路的網址只從鍵盤或標準輸入讀（打字時不顯示），不放命令列參數、不讀環境變數：命令列會被別的程式與指令歷史看到。
// - 印出來的只有「通過、沒通過」、數字、裝置的代號與種類；配對碼只印在這裡（伺服器的 log 沒有）。不印路徑、網址、金鑰。
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { probeExit, probeLines } from './accounting/report.ts';
import type { ProbeStatus } from './accounting/command.ts';
import { choicesFor, confirmLines, deletedLines, exportLines, importedLines, sameQuestion, statusLines } from './accounting/collect-report.ts';
import type { CollectStatus, ConfirmStatus } from './accounting/collector.ts';
import type { ExportStatus, ImportStatus } from './accounting/transfer.ts';
import { SCAN_VERSION } from './admin/secret-scan.ts';
import { scanUserSide, scanningLine } from './admin/user-scan.ts';
import type { ScanCost } from './admin/user-scan.ts';
import { parseArgs } from 'node:util';
import { accountingFiles } from './admin/accounting-files.ts';
import { openUserVault } from './admin/backup-key.ts';
import { connectAdmin, NotServerError } from './admin/client.ts';
import type { AdminClient } from './admin/client.ts';
import { adminKeyFile, AdminError } from './admin/channel.ts';
import { userDataCommand } from './admin/user-data.ts';
import type { DividendStatus } from './sources/dividends.ts';
import { doctorExit, doctorLines } from './admin/doctor-report.ts';
import type { DoctorCheck } from './admin/doctor-report.ts';
import type { TiingoStatus } from './sources/tiingo.ts';
import type { TiingoCheck } from './sources/tiingo-check.ts';
import { tiingoCheckLines, tiingoStatusLines } from './sources/tiingo-report.ts';
import { createContainerDeployment, currentPlatform } from './platform/index.ts';
import type { Platform } from './platform/index.ts';
import { analysisLines } from './analysis/status.ts';
import type { AnalysisStatus } from './analysis/status.ts';
import { checkAdminDataDir } from './storage/data-dir.ts';
import type { FrameStats, PerfGroup } from '@istock/model';

/** repo 的根（check-secrets 掃它的工作樹）。 */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** 可以加 --json 印原始結果的指令。 */
const JSON_COMMANDS = new Set(['perf', 'pair', 'devices', 'revoke', 'kbars-standby']);

interface PerfUpload { device: string; frameMs: number; switches: number; frames: FrameStats | null; summary: PerfGroup[] }

const USAGE = `用法：pnpm istock-admin <指令> [--data-dir <資料夾>]
  status               伺服器的狀態（能不能服務、配對了幾台、私人網路的網址設了沒）
  doctor               安全檢查與休市日的表：每一項印「通過、沒通過」；伺服器剛啟動、還查不了的項目印「還在啟動」（結束代碼 3）
  pair [--json]        產生配對碼（5 分鐘內有效、只能用一次）
  devices [--json]     配對過的裝置
  revoke <裝置代號> [--json]  撤銷一台裝置（馬上斷線）
  revoke-all           撤銷全部的裝置
  set-host             設定私人網路的網址（接著從鍵盤輸入，不顯示）
  clear-host           清掉私人網路的網址
  set-secret <名稱>    存一把金鑰進保管處（接著從鍵盤輸入，不顯示）
  secrets              保管處裡有哪些名稱（不印值）
  mark-closed <日期> [市場]   把某一天標成休市（YYYY-MM-DD）。不寫市場是台股與台指期；美股臨時休市寫 US
  unmark-closed <日期> [市場] 取消休市的標記（標錯了的時候）
  perf [--json]        裝置上傳的效能紀錄（每台最新的一份）：每種情況的次數、中位數、p95、最大值
  alert-timings        到價提醒最近幾則各段的時間（毫秒）：成交到收到、判斷、交給推播服務、推播服務回應、手機收到
  alert-outages        到價提醒最近幾段行情中斷：時段、推了什麼、補查了沒有
接永豐時（第 8 段；只印通過與否、數字、欄位的名稱與型別）：
  source               來源的狀態：等金鑰、shioaji 在跑或停了（為什麼結束的種類與錯誤代碼，不印原文）
  source-restart       再試一次：今天的重啟次數歸零、馬上啟動 shioaji（例如金鑰生效了）
  check-source         shioaji 的檢查（8-1）與資料夾的權限（8-3）
  check-secrets        找金鑰的片段：服務那邊與這個帳號這邊（repo、終端機的指令歷史、程序的命令列）（8-2）
  openapi              存下 shioaji 的介面說明，印它和轉接器以為的格式差在哪裡（握手）
  recording-summary <檔名>  錄下來的推播的摘要（欄位、型別、狀態的值、單位、時區、延遲）
  usage                來源報的今天的用量
  watchlist-probe      只讀一次永豐 App 的雲端自選股：叫不叫得到、幾組、合起來幾檔（不印群組名稱與代號；自選股第 5 段）
  futures-probe [秒數] 台指期第 0 段：金鑰收不收得到台指期近月（商品檔、歷史 1 分 K、訂閱推播幾秒，預設 60、最多 300）；只印個數、時間與欄位名稱
  index-probe [秒數]   大盤指數第 0 段：金鑰收不收得到加權與櫃買指數（商品檔、歷史 1 分 K 與往前多久、快照；推播分兩段各看幾秒，預設 60、最多 300）；只印個數、時間、代號與欄位名稱
  us-probe [秒數]      美股的試讀：金鑰收不收得到美股、標普 500 的 ETF 在不在清單（商品檔、各時段的歷史 1 分 K 與往前多久、快照、推播幾秒，預設 60、最多 300）；只印個數、時間、交易所與欄位名稱
  us-check [秒數]      美股第 2 段：用真行情核對文件沒寫清楚的事（時間、日期、時段、累計量、快照、哪些成交算價格；推播幾秒，預設 60、最多 300）；只印是、否、筆數、比例與時間，不印價格與量
  index-check          大盤指數第 3 段：今天收到的加權、櫃買推播和來源的歷史 1 分 K、快照比（筆數、時段、哪個是累計、單位的判斷、每分鐘對得上幾根）；只印個數、比例、時間與單位，不印點數、量與金額
  index-history        大盤指數的歷史 K：收盤後自己向來源查加權、櫃買的 1 分 K 合成日 K，往前補到來源最早；這個指令看進度（查到哪一天、這個晚上用了多少流量）
  index-history-auto <on|off> 指數的歷史 K 收盤後自己收（預設開著）
  index-history-reset  指數的歷史 K 進度從頭來（例如來源最早的那天判斷錯了）；已經存的 K 棒不刪
  futures-history      台指期的歷史 K 與換月：收盤後自己向來源查 1 分 K 合成日 K、算每次換月的價差，往前補到來源最早；這個指令看進度與核對（查到哪一天、換月幾次、缺哪幾次、調平後跳空有沒有變小），不印價格
  futures-history-auto <on|off> 台指期的歷史 K 收盤後自己收（預設開著）
  futures-history-reset 台指期的歷史 K 進度與換月的價差從頭來；已經存的 K 棒不刪
  us-history           美股的歷史 K：台股、指數、台指期當天的收完之後，自己向來源查有在看的那幾檔的 1 分 K（四個時段）、用正規盤的合成日 K；往前補舊的排在最後，補到來源最早；這個指令看進度，不印價格
  us-history-auto <on|off> 美股的歷史 K 收盤後自己收（預設開著）
  us-history-reset     美股的歷史 K 進度從頭來；已經存的 K 棒不刪
  tiingo-status        美股多年的日 K、配息與分割：金鑰有沒有、補了幾檔、還有幾檔在等、用了多少額度（先用 set-secret tiingo.api-key 存金鑰，15 秒內自己開始）
  tiingo-check [代號]  核對一檔美股的歷史（預設 SPY）：只讀資料庫，只印日期、筆數與一不一樣，不印價格
  snapshot-cost        查一次全市場快照，印用掉多少流量（8-7）
  watch-top [檔數]     當天快照成交量最大的幾檔當量測用的自選股（預設 100；8-4）
  watch-status         訂到幾個、收到逐筆與五檔的有幾檔（8-4）
  compare-bars         即時合成的 1 分 K 和永豐的歷史 1 分 K 逐根比對（收盤後；8-5）。第一次開始，之後再打一次看結果
  resources [日期]     資源取樣的摘要（伺服器要加 --measure；量測、8-8）
使用者資料包（docs/tasks/linux-host.md 3.5；自選股、備註、提醒、畫線、設定，在兩台電腦之間搬；直接讀寫伺服器的資料夾，要用讀得到它的帳號跑）：
  user-data [檔] [--json]
                       這一台（或那個資料包）是第幾代、什麼時候改的、有幾組自選股幾條線；只印個數與時間
  user-data-export <檔> [--json]
                       做一個資料包；檔不能已經有，不能放在 git 的工作樹裡、會同步到雲端硬碟的資料夾
  user-data-import <檔> --newest <世代> [--discard] [--json]
                       把資料包放進這一台，整份換掉（先備份原本的）；伺服器要先停。--newest 是另一台的第幾代，
                       沒聽說過寫 0；會蓋掉比較新的、或只有這一台有的改動時不收，--discard 是放棄它們
  user-data-keep --newest <世代> [--json]
                       用這一台的，放棄另一台比較新的改動；伺服器要先停
帳務（docs/tasks/accounting.md；只印個數、日期、類別與欄位名稱，不印金額、股數、代號與帳號）：
  accounting-probe <test|1|2|3|result>
                       用帳務專用的金鑰另外開一支 shioaji，看券商查得到什麼，跑完就關（看盤的不動）。test 是試跑，隨時都能跑；
                       1、2、3 在同一個交易日的 15:00 以後、20:30 以後、隔天 08:30 以前各跑一次；result 再印一次上一次的結果
  accounting-auto <on|off>
                       每個交易日 20:00 自己把帳務存進帳務資料庫，斷電、沒查到的自己補，再往回補以前的（預設關著）；
                       off 會停下正在查的、關掉帳務的 shioaji（換電腦時，舊的那一台先關）
  accounting-status    上次查的結果、存了哪幾天、缺哪幾天與原因、往回補到哪裡、對不上幾件與是哪一種情況
  accounting-backfill  往回補因為價格寫法不一樣停下來時，看過沒問題就用這個放行；也會馬上再試一次
  accounting-confirm   資料庫是從別台電腦搬來的：登入一次，確認代稱對到哪個帳戶。會印帳號最後兩碼，不要把這一段貼給別人
  accounting-export <資料夾> [--csv]
                       在那個資料夾裡建一層，放一份完整的副本給別的軟體讀（--csv 再加每個檢視表一個 CSV）；裡面是真的持股與金額。
                       資料夾要已經存在、服務的帳號寫得進去、不在 git 的工作樹裡、不會同步到雲端硬碟
  accounting-import <檔>
                       重裝或搬家時，把匯出的那一份合併進來（不蓋掉現在的）；之後要先跑 accounting-confirm 才會再收集
  accounting-import --replaced
                       退回上一版時換下來的那一份（accounting-status 會說有沒有）合併回來
  analysis-status      用現在的帳務與行情算一次交易分析：算到哪一天、幾項算不出每天的部位與是哪一種原因、花多久（不印代號與金額）
兩台之間搬帳務、備份（檔都用備份的鑰匙加密；鑰匙存在這個 Windows 帳號，伺服器不留）：
  accounting-backup-key [--restore]
                       產生備份的鑰匙，印出復原碼（收進密碼管理程式；電腦重裝之後，沒有它就打不開舊備份）。
                       --restore 是輸入復原碼放回去（從鍵盤輸入，不顯示）
  accounting-backup <資料夾或新的檔>
                       做一份加密的備份，做好之後真的打開核對一次；伺服器要開著
  accounting-backup-done
                       只給主機的管家用：電腦收到備份、核對過了，記下時間（狀態印的「上次備份」）
  accounting-check <備份檔或資料夾>
                       打開一份備份（資料夾就挑最新的）整份驗過，印幾次查詢、存了哪幾天與核對碼；不用開伺服器
  accounting-import <備份檔>
                       和上面的 accounting-import 一樣，加密的檔自己認得出來；匯入之後會和檔裡的核對
  accounting-export <資料夾> --from <備份檔或資料夾> [--csv]
                       從備份匯出，不用開伺服器，也不用連主機
  accounting-delete    刪掉全部的帳務資料與收集的設定（要再輸入一次確認）；匯出過的、別台的備份要自己刪
FinLab 的帳號（docs/tasks/finlab-adapter.md；不印憑證）：
  finlab-login         登入 FinLab：在瀏覽器打開登入頁，登入後憑證直接存進保管處（畫面上不顯示）
  finlab-status        有沒有憑證、正在不在登入、版本

證交所、櫃買中心的公開資料（docs/tasks/twse-tpex-adapter.md）：
  exchange-sync        現在就在背景補一次：官方的事件表與日 K（第一次約 3 小時；抓過的不再抓，重開接著抓；平常每天 18:00 後自動補）
  exchange-status      事件抓到哪天、日 K 補到哪裡、上次的結果、被擋的次數
  exchange-audit       官方沒有、我們有的事件分類數一數（不印代號）
  dividend-sync        現在就把最近一天的除權息公告、每股股利與報酬指數抓下來（docs/tasks/trade-analysis.md；平常伺服器開著時自己抓）
  dividend-status      公告收到哪一天、存了幾則、漏了哪幾天（漏掉的補不回來）；每股股利與報酬指數補到哪裡

K 棒資料模組（docs/tasks/twse-tpex-adapter.md 3.10；只收官方有或對得上官方的，檔裡沒有來源欄）：
  kbars-export [full]  在背景匯出到資料夾的 kbars/：full 是完整檔，不加是上次之後的更新檔（交易所的資料每天補完後也會自己出）
  kbars-import <檔> [sha256]
                       在背景匯入一個完整檔或更新檔（服務的帳號要讀得到那個檔；給 sha256 就先核對）
  kbars-publish [帳號/repo]
                       把還沒上傳的檔與 manifest 放上私人 repo（第一次給 repo；金鑰先用 set-secret github.kbars-token 存）；之後每次匯出完自己上傳
  kbars-restore [帳號/repo]
                       換機器時：從私人 repo 把檔全部拿回來、寫進資料庫，從那裡接著出；停在一半就再跑一次。拿完之前不匯出、不上傳
  kbars-standby [on|off]
                       這台電腦是不是主機的備援：是的話 K 棒由主機匯出與上傳，這一台不做（控制面板換到主機時自己會記）
  kbars-status         匯出、匯入、上傳、同步跑到哪裡，manifest（每個檔的版本、雜湊、大小、筆數），除權息公告都傳上去了沒有
  kbars-minute-export [YYYY-MM]
                       在背景重出要重出的 1 分 K 月份（給月份就連那個月一起），再同步、上傳（收集完平常會自己出）
  kbars-mirror <資料夾|off>
                       出檔之後先同步一份到這個資料夾，再上傳（資料夾要已經存在、服務的帳號寫得進去、不在 git 的工作樹裡）

全市場 1 分 K（docs/tasks/minute-kbars.md；收盤後 14:30 到隔天 07:30 收當天的、再往前回補，流量只用兩成的九成）：
  minute-run [最多幾個請求]
                       現在就在背景跑一輪（14:30 到隔天 07:30 才能跑；給數字就最多送這麼多個請求）
  minute-auto <on|off> 每天收盤後自動跑（預設關著：第一次先手動跑、看過數字再打開）
  minute-status        上一輪做了什麼、每檔每天真正的流量、回補做到哪一段、來源最早到哪一天、今天的用量
  minute-reset         回補的進度從頭來（已經有的不重查；清掉記下的「來源最早的日子」）`;

// 用這台電腦的時區（sv-SE 的寫法是 YYYY-MM-DD HH:MM）。
const LOCAL = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtTime = (micros: unknown) => (typeof micros === 'number' ? LOCAL.format(new Date(micros / 1000)) : '—');

/** 讀一行輸入：終端機時不顯示打的字；標準輸入是導過來的時讀到第一個換行。 */
async function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0] ?? '';
  }
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = '';
    const done = (result: string | Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      if (result instanceof Error) reject(result); else resolve(result);
    };
    const onData = (data: Buffer) => {
      for (const ch of data.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(value);
        if (ch === '\u0003') return done(new Error('取消了'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/** 連到正在跑的伺服器；連不上的原因寫在錯誤裡。 */
async function connect(dataDir: string, platform: Platform): Promise<AdminClient> {
  let passcode: Buffer;
  try {
    passcode = Buffer.from(readFileSync(adminKeyFile(dataDir), 'utf8').trim(), 'hex');
  } catch { throw new AdminError('伺服器沒在跑（找不到管理通道的通行碼），或這個帳號讀不到它', 'not-running'); }
  if (passcode.length !== 32) throw new AdminError('管理通道的通行碼看不懂：重開伺服器', 'not-running');
  try { return await connectAdmin(platform.adminEndpoint(dataDir), passcode); } catch (error) {
    throw new AdminError(error instanceof NotServerError ? error.message : '連不上伺服器的管理通道', 'not-running');
  }
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: { 'data-dir': { type: 'string' }, json: { type: 'boolean' }, csv: { type: 'boolean' }, replaced: { type: 'boolean' }, newest: { type: 'string' }, discard: { type: 'boolean' },
      // 加密的帳務備份（admin/accounting-files.ts）；vault-key-dir、key-stdin、same、after（accounting-check 和這一份比，少了幾筆）是主機的管家與控制面板用的。
      from: { type: 'string' }, restore: { type: 'boolean' }, 'vault-key-dir': { type: 'string' }, 'key-stdin': { type: 'boolean' }, same: { type: 'string' }, after: { type: 'string' } } });
  } catch {
    console.error(USAGE);
    return 2;
  }
  const [command, ...rest] = parsed.positionals;
  if (!command || (parsed.values.csv && command !== 'accounting-export') || (parsed.values.replaced && command !== 'accounting-import') || (parsed.values.from !== undefined && command !== 'accounting-export') || (parsed.values.restore && command !== 'accounting-backup-key')) { console.error(USAGE); return 2; }

  const platform = currentPlatform();
  let dir: string;
  try {
    dir = parsed.values['data-dir'] ?? platform.defaultDataDir(process.env, homedir());
  } catch {
    console.error('找不到伺服器的資料夾：用 --data-dir 指定');
    return 2;
  }
  const checked = checkAdminDataDir(dir, platform);
  if (!checked.ok) { console.error(`資料夾不能用：${checked.reason}`); return 2; }
  if (command.startsWith('user-data')) return userDataCommand(checked.dir, command, rest, parsed.values) ?? (console.error(USAGE), 2);
  if (parsed.values.newest !== undefined || parsed.values.discard) { console.error(USAGE); return 2; }

  if (command.startsWith('accounting-')) {
    const keyDir = parsed.values['vault-key-dir'];
    const done = await accountingFiles(command, rest, parsed.values, {
      dataDir: checked.dir, hidden: readHidden, connect: () => connect(checked.dir, platform), sameQuestion: allSame,
      host: keyDir === undefined ? undefined : createContainerDeployment({ dataDir: checked.dir, keyDir, socketDir: checked.dir, serveStatusDir: checked.dir }).platform,
      question: async (text) => await withQuestions((ask) => ask(text)) ?? '',
      platform,
      async userVault(restoring = false) {
        const file = platform.userVaultFile();
        if (!file) throw new AdminError('備份的鑰匙存在 Windows 的帳號裡，這個平台沒有地方存', 'key');
        mkdirSync(dirname(file), { recursive: true });
        return openUserVault(file, () => platform.createVault(file, { info() {}, warn() {} }), restoring);
      },
    });
    if (done === 2) console.error(USAGE);
    if (done !== undefined) return done;
  }
  if (parsed.values['vault-key-dir'] !== undefined || parsed.values['key-stdin'] || parsed.values.same !== undefined) { console.error(USAGE); return 2; }

  let request: { cmd: string; args?: Record<string, unknown> };
  switch (command) {
    case 'status': case 'doctor': case 'pair': case 'devices': case 'revoke-all': case 'clear-host': case 'secrets': case 'perf': case 'alert-timings': case 'alert-outages':
    case 'source': case 'source-restart': case 'check-source': case 'check-secrets': case 'openapi': case 'watchlist-probe': case 'usage': case 'snapshot-cost': case 'watch-status': case 'compare-bars': case 'index-check': case 'index-history': case 'index-history-reset': case 'futures-history': case 'futures-history-reset': case 'us-history': case 'us-history-reset':
    case 'finlab-status': case 'exchange-sync': case 'exchange-status': case 'exchange-audit': case 'dividend-sync': case 'dividend-status': case 'kbars-status': case 'minute-status': case 'minute-reset': case 'tiingo-status':
      request = { cmd: command };
      break;
    case 'tiingo-check':
      if (rest.length > 1) { console.error(USAGE); return 2; }
      request = { cmd: command, args: rest[0] === undefined ? {} : { instrument: rest[0].toUpperCase() } };
      break;
    case 'futures-probe': case 'index-probe': case 'us-probe': case 'us-check':
      if (rest.length > 1 || (rest[0] !== undefined && (!/^[1-9]\d{0,2}$/.test(rest[0]) || Number(rest[0]) > 300))) { console.error(USAGE); return 2; }
      request = { cmd: command, args: rest[0] ? { seconds: Number(rest[0]) } : {} };
      break;
    case 'accounting-probe':
      if (rest.length !== 1 || !['test', '1', '2', '3', 'result'].includes(rest[0]!)) { console.error(USAGE); return 2; }
      request = { cmd: command, args: rest[0] === 'result' ? { action: 'status' } : { action: 'start', run: rest[0] } };
      break;
    case 'analysis-status': case 'accounting-status': case 'accounting-backfill': case 'accounting-confirm': case 'accounting-delete':
      if (rest.length) { console.error(USAGE); return 2; }
      request = { cmd: command };
      break;
    case 'accounting-export': case 'accounting-import':
      if (rest.length !== (parsed.values.replaced ? 0 : 1)) { console.error(USAGE); return 2; }
      // 服務那邊檢查：路徑照原樣送。
      request = { cmd: command, args: command === 'accounting-export' ? { dir: rest[0], csv: parsed.values.csv === true } : parsed.values.replaced ? { replaced: true } : { path: rest[0] } };
      break;
    case 'kbars-export':
      if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== 'full')) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { full: rest[0] === 'full' } };
      break;
    case 'minute-run':
      if (rest.length > 1 || (rest[0] !== undefined && !/^[1-9]\d{0,5}$/.test(rest[0]))) { console.error(USAGE); return 2; }
      request = { cmd: command, args: rest[0] ? { max: Number(rest[0]) } : {} };
      break;
    case 'accounting-auto': case 'minute-auto': case 'index-history-auto': case 'futures-history-auto': case 'us-history-auto':
      if (rest.length !== 1 || (rest[0] !== 'on' && rest[0] !== 'off')) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { on: rest[0] === 'on' } };
      break;
    case 'kbars-minute-export':
      if (rest.length > 1 || (rest[0] !== undefined && !/^\d{4}-\d{2}$/.test(rest[0]))) { console.error(USAGE); return 2; }
      request = { cmd: command, args: rest[0] ? { month: rest[0] } : {} };
      break;
    case 'kbars-mirror':
      if (rest.length !== 1) { console.error(USAGE); return 2; }
      // 服務那邊檢查：路徑照原樣送（不換成這個帳號的目前資料夾底下），相對路徑會被拒絕。
      request = { cmd: command, args: { dir: rest[0] } };
      break;
    case 'kbars-standby':
      if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== 'on' && rest[0] !== 'off')) { console.error(USAGE); return 2; }
      request = { cmd: command, args: rest[0] ? { on: rest[0] === 'on' } : {} };
      break;
    case 'kbars-publish': case 'kbars-restore':
      if (rest.length > 1) { console.error(USAGE); return 2; }
      request = { cmd: command, args: rest[0] ? { repo: rest[0] } : {} };
      break;
    case 'kbars-import':
      if (rest.length < 1 || rest.length > 2 || (rest[1] !== undefined && !/^[0-9a-fA-F]{64}$/.test(rest[1]))) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { path: resolve(rest[0]!), ...(rest[1] ? { sha256: rest[1] } : {}) } };
      break;
    case 'finlab-login':
      if (rest.length) { console.error(USAGE); return 2; }
      request = { cmd: 'finlab-login-start' };
      break;
    case 'recording-summary':
      if (!rest[0]) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { name: rest[0] } };
      break;
    case 'watch-top':
      request = { cmd: command, args: rest[0] ? { n: Number(rest[0]) } : {} };
      break;
    case 'resources':
      request = { cmd: command, args: rest[0] ? { day: rest[0] } : {} };
      break;
    case 'revoke':
      if (!rest[0]) { console.error(USAGE); return 2; }
      request = { cmd: 'revoke', args: { id: rest[0] } };
      break;
    case 'mark-closed':
    case 'unmark-closed':
      if (!rest[0]) { console.error(USAGE); return 2; }
      request = { cmd: command, args: { day: rest[0], ...(rest[1] ? { venue: rest[1] } : {}) } };
      break;
    case 'set-host':
    case 'set-secret':
      // 值不准放在命令列（命令列會被別的程式與指令歷史看到）。
      if (command === 'set-host' ? rest.length > 0 : rest.length !== 1) { console.error(`${USAGE}\n（值不放在命令列：執行之後再輸入）`); return 2; }
      request = { cmd: command, args: command === 'set-secret' ? { name: rest[0] } : {} };
      break;
    default:
      console.error(USAGE);
      return 2;
  }

  let client;
  try { client = await connect(checked.dir, platform); } catch (error) { console.error((error as Error).message); return 1; }
  try {
    // 先確認對方是真的伺服器，才讀要送的值。
    if (command === 'set-host') request.args = { host: await readHidden('私人網路的網址（不顯示）：') };
    if (command === 'set-secret') request.args = { ...request.args, value: await readHidden('金鑰的值（不顯示）：') };
    if (command === 'finlab-login') return await finlabLogin(client, platform);
    if (command === 'accounting-probe') return await accountingProbe(client, request.args ?? {});
    if (command === 'accounting-confirm') return await accountingConfirm(client);
    if (command === 'accounting-delete') {
      if (await withQuestions((ask) => ask('會刪掉這台電腦上全部的帳務資料，刪掉的餘額、交割款與每天的庫存抓不回來。確定的話輸入 delete：')) !== 'delete') { console.log('沒有刪'); return 1; }
      const done = await client.call(command, { sure: true }) as { removed: boolean };
      console.log(deletedLines(done.removed).join('\n'));
      return done.removed ? 0 : 1;
    }
    if (command === 'accounting-export') { console.log(exportLines(await client.call(command, request.args) as ExportStatus).join('\n')); return 0; }
    if (command === 'accounting-import') return await accountingImport(client, request.args ?? {});
    if (command === 'analysis-status') { console.log(analysisLines(await client.call(command) as AnalysisStatus).join('\n')); return 0; }
    if (command.startsWith('accounting-')) {
      const status = await client.call(request.cmd, request.args) as CollectStatus;
      // 控制面板看這台有沒有帳務、要不要確認帳戶用的。
      console.log(parsed.values.json && command === 'accounting-status' ? JSON.stringify(status) : statusLines(status).join('\n'));
      return 0;
    }
    if (command === 'check-secrets') {
      // 服務那邊掃完才回結果，中間沒有東西可以印：先說在掃、上次花多久（舊版的伺服器沒有這個指令，就不說多久）。
      const last = await client.call('check-secrets-last').catch(() => null) as ScanCost | null;
      console.log(scanningLine(last));
      return await printSecrets(await client.call(request.cmd, request.args) as SecretsResult, platform, client);
    }
    const result = await client.call(request.cmd, request.args);
    // Linux 的終端機用的就是伺服器的帳號，一定讀得到：保管處的權限由伺服器那邊查。
    if (command === 'check-source') return printChecks([...(result as Check[]), ...(platform.name === 'windows' ? unreadable(checked.dir) : [])]);
    // --json：給程式讀（控制面板的「裝置」頁用 pair、devices、revoke，換機器時用 kbars-standby）。
    if (parsed.values.json && JSON_COMMANDS.has(command)) console.log(JSON.stringify(result));
    else print(command, result);
    return command === 'doctor' && Array.isArray(result) ? doctorExit(result as DoctorCheck[]) : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : '指令失敗');
    return 1;
  } finally {
    client.close();
  }
}

interface Check { name: string; ok: boolean; detail: string }

const LOGIN_RESULTS: Record<string, string> = {
  ok: 'FinLab 登入成功，憑證已經存進保管處',
  auth: 'FinLab 沒有登入成功（被拒絕或逾時）',
  timeout: '等太久，登入頁已經失效：再跑一次 finlab-login',
  package: 'FinLab 的套件回的格式和預期的不一樣（套件可能改版了）',
  network: '連不上 FinLab',
};

/** 登入 FinLab：伺服器開始登入、回登入網址，這裡用瀏覽器打開，再等伺服器說結果（憑證不經過這個視窗）。 */
async function finlabLogin(client: { call(cmd: string, args?: Record<string, unknown>): Promise<unknown> }, platform: { openUrl(url: string): boolean }): Promise<number> {
  const started = await client.call('finlab-login-start') as { url?: unknown };
  if (typeof started.url !== 'string') { console.error('伺服器沒有回登入網址'); return 1; }
  const opened = platform.openUrl(started.url);
  console.log(opened ? '已經在瀏覽器打開 FinLab 的登入頁，登入後回到這裡。' : '請把下面的網址貼到瀏覽器，登入後回到這裡：');
  console.log(started.url);
  console.log('等登入完成（最多 6 分鐘）…');
  const done = await client.call('finlab-login-wait') as { result?: unknown };
  const result = typeof done.result === 'string' ? done.result : 'other';
  console.log(LOGIN_RESULTS[result] ?? `沒有登入成功（${result}）`);
  return result === 'ok' ? 0 : 1;
}

/** 帳務探針在伺服器的背景跑：每 3 秒問一次，做到哪裡變了就印一行，跑完印結果。視窗關掉不影響它，之後用 result 看。 */
async function accountingProbe(client: { call(cmd: string, args?: Record<string, unknown>): Promise<unknown> }, args: Record<string, unknown>): Promise<number> {
  let status = await client.call('accounting-probe', args) as ProbeStatus;
  if (status.running) console.log('開始了，可能要幾分鐘。不要關掉這個視窗；不小心關了，等一下跑 accounting-probe result 看結果。');
  for (let shown = ''; status.running; status = await client.call('accounting-probe', { action: 'status' }) as ProbeStatus) {
    if (status.progress && status.progress !== shown) { shown = status.progress; console.log(`${status.seconds ?? 0} 秒｜${shown}`); }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  if (!status.result) { console.error('沒有結果：這次伺服器啟動之後還沒跑過，或中途出錯了'); return 1; }
  console.log(probeLines(status.result).join('\n'));
  return probeExit(status.result);
}

/** 問幾個問題，一個回答一行（看得到打的字）。輸入結束了是 undefined。 */
async function withQuestions<T>(fn: (ask: (prompt: string) => Promise<string | undefined>) => Promise<T>): Promise<T> {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  const answers = lines[Symbol.asyncIterator]();
  try {
    return await fn(async (prompt) => {
      lines.setPrompt(prompt);
      lines.prompt();
      const got = await answers.next();
      return got.done ? undefined : got.value.trim();
    });
  } finally { lines.close(); }
}

/** 換了電腦：伺服器登入一次、拿到帳戶清單，使用者一個一個選代稱對到哪個（只印種類與最後兩碼）。 */
async function accountingConfirm(client: { call(cmd: string, args?: Record<string, unknown>): Promise<unknown> }): Promise<number> {
  let status = await client.call('accounting-confirm', { action: 'start' }) as ConfirmStatus;
  for (let shown = ''; status.running && status.aliases.length; status = await client.call('accounting-confirm', { action: 'status' }) as ConfirmStatus) {
    if (status.progress && status.progress !== shown) { shown = status.progress; console.log(shown); }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  console.log(confirmLines(status).join('\n'));
  if (!status.aliases.length) return 0;
  if (!status.listed) return 1;
  const { aliases, choices } = status;
  const choose = await withQuestions(async (ask) => {
    const picked: Record<string, number> = {};
    for (const alias of aliases) {
      const { text, allowed } = choicesFor(alias, choices.filter((c) => !Object.values(picked).includes(c.n)));
      let answer: string | undefined = '';
      while (answer !== undefined && !allowed.includes(answer)) answer = await ask(text);
      if (answer === undefined) return undefined;
      picked[alias.alias] = Number(answer);
    }
    return picked;
  });
  if (!choose) { console.log('沒有選完，什麼都沒改'); return 1; }
  console.log(confirmLines(await client.call('accounting-confirm', { action: 'accept', choose }) as ConfirmStatus).join('\n'));
  return 0;
}

/** 匯入：看不出同一個代稱是不是同一個帳戶時，一個一個問，都說是才真的匯入。 */
const allSame = ({ ask: accounts }: Extract<ImportStatus, { ask: unknown }>) => withQuestions(async (ask) => {
  for (const account of accounts) if (await ask(sameQuestion(account)) !== 'yes') return false;
  return true;
});
async function accountingImport(client: { call(cmd: string, args?: Record<string, unknown>): Promise<unknown> }, args: Record<string, unknown>): Promise<number> {
  let status = await client.call('accounting-import', args) as ImportStatus;
  if ('ask' in status) {
    const { ask: accounts } = status;
    if (!await allSame(status)) { console.log('沒有匯入，什麼都沒改'); return 1; }
    status = await client.call('accounting-import', { ...args, sure: accounts.map((a) => a.account) }) as ImportStatus;
    if ('ask' in status) { console.log('檔的內容在確認之後變了，沒有匯入：再跑一次'); return 1; }
  }
  console.log(importedLines(status).join('\n'));
  return 0;
}

function printChecks(checks: readonly Check[]): number {
  for (const r of checks) console.log(`${r.ok ? '通過' : '沒通過'}｜${r.name}${r.detail ? `｜${r.detail}` : ''}`);
  const failed = checks.filter((r) => !r.ok).length;
  console.log(failed ? `沒通過：${failed} 項` : `全部通過：${checks.length} 項`);
  return failed ? 1 : 0;
}

/** 8-3：用這個帳號（使用者的）讀伺服器的資料夾、保管處、shioaji 的資料夾、錄行情的資料夾，都要被拒絕。 */
function unreadable(dataDir: string): Check[] {
  const targets: [string, string, 'dir' | 'file'][] = [
    ['伺服器的資料夾', dataDir, 'dir'], ['保管處', join(dataDir, 'vault.json'), 'file'], ['shioaji 的資料夾', join(dataDir, 'shioaji'), 'dir'],
    ['錄行情的資料夾', join(REPO_ROOT, '.local', 'recordings'), 'dir'],
  ];
  return targets.map(([name, path, kind]) => {
    if (name === '錄行情的資料夾' && !existsSync(path)) return { name: `這個帳號讀不到${name}`, ok: true, detail: '還沒有' };
    try {
      if (kind === 'dir') readdirSync(path); else readFileSync(path);
      return { name: `這個帳號讀不到${name}`, ok: false, detail: '讀得到' };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { name: `這個帳號讀不到${name}`, ok: code === 'EACCES' || code === 'EPERM', detail: code ?? '' };
    }
  });
}

interface SecretsResult { found: number; files: number; unread: number; unchecked?: number; version?: number; serviceLog: boolean; outsideLog?: string; budget: { left: number; refillMs: number }; cost: { seconds: number; memoryAddMB: number }; hits?: { at: string; path: string; count: number }[]; unreadPaths?: { at: string; path: string }[] }

/**
 * 8-2：服務那邊的結果，加上這個帳號這邊的：把字段分批送給服務比對（金鑰不在這個程序裡）。印個數，服務那邊的另外印位置與相對路徑（不印內容）。
 * 讀不到的位置、一個檔都沒掃到、一個程序的命令列都沒讀到，都不算通過。
 */
async function printSecrets(server: SecretsResult, platform: ReturnType<typeof currentPlatform>, client: { call(cmd: string, args?: Record<string, unknown>): Promise<unknown> }): Promise<number> {
  if (server.version !== SCAN_VERSION) { console.error('伺服器與 istock-admin 的版本不一樣：重開伺服器'); return 1; }
  const user = await scanUserSide(
    REPO_ROOT, async (tokens) => ((await client.call('check-secrets-tokens', { tokens })) as { matches: number[] }).matches,
    { historyDirs: () => platform.measure.historyDirs(), commandLines: () => platform.measure.commandLines(), pathKey: (path) => platform.pathKey(path) },
    {
      ...server.budget,
      onWait: (batches, left, waitMs) => console.log(`這個帳號這邊的字段要分 ${batches} 批比對，伺服器只剩 ${left} 次：大約還要 ${Math.ceil(waitMs / 60_000)} 分鐘，每分鐘送一批，不要關掉這個視窗`),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    },
  );
  console.log(`服務那邊：掃了 ${server.files} 個檔，找到 ${server.found} 處${server.unread ? `；${server.unread} 個位置讀不到` : ''}${server.serviceLog || server.outsideLog ? '' : '（沒給服務管理員的 log 資料夾）'}`);
  if (server.outsideLog) console.log(`  ${server.outsideLog}`);
  console.log(`  花了 ${server.cost.seconds} 秒，伺服器的記憶體最多比開始時多 ${server.cost.memoryAddMB} MB`);
  // 在哪裡：位置的名稱、底下的相對路徑與處數（不含內容）。
  for (const h of server.hits ?? []) console.log(`  找到｜${h.at}｜${h.path}｜${h.count} 處`);
  for (const u of server.unreadPaths ?? []) console.log(`  讀不到｜${u.at}｜${u.path}`);
  // 保管處裡永豐以外的值，沒有一段長到能比對的（只印個數）：那幾個值找不到，不影響通過與否。
  if (server.unchecked) console.log(`  保管處裡有 ${server.unchecked} 個值沒有任何一段比得到（每段都太短）`);
  console.log(`這個帳號這邊：掃了 ${user.files} 個檔、${user.processes} 個程序的命令列，找到 ${user.found} 處${user.unread ? `；${user.unread} 個位置讀不到` : ''}`);
  const found = server.found + user.found;
  const unread = server.unread + user.unread;
  const empty = server.files === 0 || user.files === 0 || user.processes === 0;
  if (unread) console.log(`沒掃完：${unread} 個位置讀不到（不算通過）`);
  if (empty) console.log('沒掃完：有一邊一個檔或一個程序都沒讀到（不算通過）');
  const ok = found === 0 && unread === 0 && !empty;
  console.log(ok ? '通過：0 處' : found ? `沒通過：找到 ${found} 處` : '沒通過：沒掃完');
  return ok ? 0 : 1;
}

function print(command: string, result: unknown) {
  if (command === 'doctor' && Array.isArray(result)) {
    for (const line of doctorLines(result as DoctorCheck[])) console.log(line);
    return;
  }
  if (command === 'pair') {
    const r = result as { code: string; expiresAt: number };
    console.log(`配對碼：${r.code}`);
    console.log(`在裝置上輸入；${fmtTime(r.expiresAt)} 前有效，只能用一次`);
    return;
  }
  if (command === 'devices' && Array.isArray(result)) {
    if (!result.length) { console.log('還沒有配對過的裝置'); return; }
    for (const d of result as { id: string; label: string; createdAt: number; lastSeenAt: number | null; revoked: boolean }[]) {
      console.log(`${d.id}｜${d.label}｜配對 ${fmtTime(d.createdAt)}｜最後連線 ${fmtTime(d.lastSeenAt)}${d.revoked ? '｜已撤銷' : ''}`);
    }
    return;
  }
  if (command === 'watchlist-probe' && result && typeof result === 'object') {
    const r = result as { ok: boolean; error?: { kind: string; status?: number; code?: string }; shape?: string; groups?: number; items?: number; groupFields?: string[]; topFields?: string[]; unknownFields?: number; schema?: string[]; schemaOthers?: number };
    if (!r.ok) console.log(`叫不到：${r.error?.kind ?? '—'}${r.error?.status ? ` ${r.error.status}` : ''}${r.error?.code ? `（${r.error.code === 'other' ? '其他錯誤碼' : r.error.code}）` : ''}`);
    else if (r.shape === 'unknown') console.log('叫得到，但回應的格式看不懂（不數幾組、幾檔）');
    else console.log(`叫得到：永豐 App 的雲端自選股 ${r.groups} 組${r.items === undefined ? '（看不出哪一欄是股票，不數檔數）' : `、合起來 ${r.items} 檔`}`);
    if (r.topFields?.length) console.log(`回應的欄位：${r.topFields.join('、')}`);
    if (r.groupFields?.length) console.log(`每組的欄位：${r.groupFields.join('、')}`);
    if (r.unknownFields) console.log(`另外 ${r.unknownFields} 個欄位不認得（名稱不印）`);
    console.log(`介面說明寫的格式：${r.schema?.length ? r.schema.join('、') : '（沒有認得的欄位）'}${r.schemaOthers ? `；另外 ${r.schemaOthers} 個欄位不認得（名稱不印）` : ''}`);
    return;
  }
  if (command === 'finlab-status' && result && typeof result === 'object') {
    const r = result as Record<string, unknown>;
    const v = (r.versions ?? {}) as Record<string, unknown>;
    console.log(`憑證：${r.credentials ? '有' : '沒有（先跑 finlab-login）'}`);
    console.log(`正在登入：${r.running ? '是' : '沒有'}`);
    console.log(`版本：uv ${v.uv ?? '—'}｜Python ${v.python ?? '—'}｜finlab ${v.finlab ?? '—'}`);
    return;
  }
  if (command === 'exchange-status' && result && typeof result === 'object') {
    const r = result as { running: boolean; startedAt: number | null; finishedAt: number | null; counts: Record<string, unknown> | null; venues: Record<string, Record<string, unknown>>;
      last: { lastResult?: string; lastSuccessAt?: number; eventsThrough?: string; events?: { rows: number; saved: number; mismatched: number; unknownCodes: number; offTick: number; failed: string[] }; delisted?: Record<string, number | string> };
      delistedBars?: Record<string, { running: boolean; left: number; days: number; bars: number; stopped: string | null }> | null };
    const last = r.last ?? {};
    console.log(`正在跑：${r.running ? '是' : '沒有'}｜開始 ${fmtTime(r.startedAt)}｜結束 ${fmtTime(r.finishedAt)}`);
    console.log(`上次的結果：${last.lastResult ?? '—'}｜上次成功 ${fmtTime(last.lastSuccessAt)}｜事件表抓到 ${last.eventsThrough ?? '—'}`);
    const e = last.events;
    if (e) console.log(`事件：官方 ${e.rows} 筆｜寫進去 ${e.saved}｜蓋掉伺服器自己看出來、參考價又不一樣的 ${e.mismatched}｜清單外 ${e.unknownCodes}｜看不懂 ${e.offTick}${e.failed.length ? `｜沒抓完：${e.failed.join('、')}` : ''}`);
    const gone = (x: number | string | undefined) => (typeof x === 'number' ? `${x} 家` : x === 'short' ? '比上一份短，留著上一份' : `沒抓到（${x ?? '—'}），留著上一份`);
    if (last.delisted) console.log(`下市清單：上市 ${gone(last.delisted.TWSE)}｜上櫃 ${gone(last.delisted.TPEX)}`);
    for (const [v, x] of Object.entries(r.delistedBars ?? {})) console.log(`${v} 下市股票的日 K：${x.left ? `還有 ${x.left} 天沒看（平日 08:00～18:00、20:00～21:30 不補）` : '補完了'}${x.running ? '｜正在補' : ''}${x.days ? `｜上次看了 ${x.days} 天、寫了 ${x.bars} 根` : ''}${x.stopped ? `｜停下來：${x.stopped}，隔一小時再試` : ''}`);
    for (const [v, x] of Object.entries(r.venues)) {
      console.log(`${v}：抓過 ${x.days} 天（${x.from ?? '—'}～${x.to ?? '—'}）${x.reachedStart ? `｜到頭了（${x.reachedStart}）` : ''}${typeof x.requests === 'number' ? `｜這次開機送了 ${x.requests} 個請求、被擋 ${x.blocks} 次` : ''}`);
    }
    const c = r.counts;
    if (c) console.log(`上次：${c.days} 天（休市 ${c.emptyDays}）｜寫了 ${c.bars} 根｜和原本的不一樣而蓋掉 ${c.replaced} 根｜清單外 ${c.unknownCodes}｜看不懂 ${c.offTick}｜停下來的：${JSON.stringify(c.stopped)}`);
    return;
  }
  if (command === 'dividend-status' && result && typeof result === 'object') {
    const r = result as DividendStatus;
    const results = { ok: '成功', late: '官網還沒放最近一天的，等一下再試', empty: '表是空的，等一下再試', shrunk: '比以前存的少太多，整批沒收', format: '格式和以前不一樣，整批沒收', blocked: '被網站擋住', network: '連不上', failed: '沒存成' };
    console.log(`正在抓：${r.running ? '是' : '沒有'}｜總共存了 ${r.total} 則除權息公告`);
    for (const f of r.feeds) {
      console.log(`${f.venue}：收過 ${f.days} 天（${f.from ?? '—'}～${f.to ?? '—'}）${f.missing.length ? `｜漏了 ${f.missing.length} 個交易日：${f.missing.slice(-10).join('、')}` : ''}`);
      console.log(`  上次抓 ${fmtTime(f.lastTryAt)}：${f.result ? results[f.result] : '還沒抓過'}｜上次成功 ${fmtTime(f.lastOkAt)}${f.counts ? `｜整張表 ${f.counts.rows} 則、除權息 ${f.counts.kept} 則（有發放日 ${f.counts.payDays}）、新存 ${f.counts.added}、看不懂 ${f.counts.skipped}` : ''}`);
    }
    const { tables, totalReturn: index } = r.tables;
    const last = (t: { lastTryAt?: number; lastOkAt?: number; result?: keyof typeof results }) => `上次抓 ${fmtTime(t.lastTryAt)}：${t.result ? results[t.result] : '還沒抓過'}${t.result === 'ok' ? '' : `｜上次成功 ${fmtTime(t.lastOkAt)}`}`;
    console.log(`每股股利與換發率：${r.tables.running ? '正在抓' : '沒有在抓'}`);
    for (const t of tables) console.log(`  ${t.id}：${t.rows} 筆${t.from ? `｜抓過 ${t.from}～${t.through ?? '—'}${t.complete ? '（補到最早了）' : '（還在往回補）'}` : ''}${t.past && t.past !== 'ok' ? `｜往回補：${results[t.past]}` : ''}${t.gaps?.length ? `｜讀不懂先跳過 ${t.gaps.map((g) => `${g.from}～${g.to}`).join('、')}` : ''}${t.revisions ? `｜改過 ${t.revisions} 次` : ''}${t.details ? `｜還有 ${t.details} 筆的明細沒有答案` : ''}${t.asked && t.asked !== 'ok' ? `｜上次問明細：${results[t.asked]}` : ''}${t.rights?.rows ? `｜現金增資 ${t.rights.rows} 筆，${t.rights.priced} 筆有認購價與認購率${t.rights.left ? `，${t.rights.left} 筆還沒重問` : ''}` : ''}｜${last(t)}`);
    console.log(`  報酬指數：${index.days} 天${index.from ? `（${index.from}～${index.through ?? '—'}）${index.complete ? '' : '（還在往回補）'}` : ''}${index.missing.length ? `｜少了 ${index.missing.length} 個交易日：${index.missing.slice(-10).join('、')}` : ''}｜${last(index)}`);
    return;
  }
  if (command.startsWith('tiingo-') && result && typeof result === 'object') {
    console.log((command === 'tiingo-check' ? tiingoCheckLines(result as TiingoCheck) : tiingoStatusLines(result as TiingoStatus)).join('\n'));
    return;
  }
  if (command === 'status' && result && typeof result === 'object') {
    const labels: Record<string, string> = {
      mode: '行情', serving: '能不能服務', funnel: '轉送', privateHost: '私人網路的網址', devices: '配對的裝置',
      connections: '連著的裝置', tradingDay: '交易日', market: '市場', instruments: '商品清單', queries: '向來源查詢', vault: '保管處', secrets: '保管處的金鑰',
      memory: '省記憶體的設定',
    };
    for (const [key, value] of Object.entries(result)) {
      const shown = typeof value === 'boolean' ? (value ? '可以' : '不行') : typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
      console.log(`${labels[key] ?? key}：${shown}`);
    }
    return;
  }
  if (command === 'perf' && Array.isArray(result)) {
    if (!result.length) { console.log('還沒有裝置上傳效能紀錄'); return; }
    const ms = (v: number | undefined) => (v === undefined ? '—' : `${v.toFixed(1)}`);
    for (const r of result as PerfUpload[]) {
      console.log(`裝置 ${r.device}｜正常畫面間隔 ${ms(r.frameMs)} 毫秒｜切換 ${r.switches} 次${r.frames ? `｜掉格 ${r.frames.dropped}、最長一格 ${ms(r.frames.longestMs)} 毫秒` : ''}`);
      for (const g of r.summary) {
        const stat = (label: string, s: { count: number; median: number; p95: number; max: number } | null) => (s ? `${label} 中位數 ${ms(s.median)}、p95 ${ms(s.p95)}、最大 ${ms(s.max)}` : `${label} —`);
        console.log(`  ${g.key}｜${g.total} 次（沒畫完 ${(g.interruptedRatio * 100).toFixed(1)}%）｜${stat('價格', g.price)}｜${stat('K 線完整', g.chart)}｜趕上下一個畫面 ${g.nextFrameRatio === null ? '—' : `${(g.nextFrameRatio * 100).toFixed(1)}%`}`);
      }
    }
    return;
  }
  if (command === 'secrets') {
    const names = (result as { names: string[] }).names;
    console.log(names.length ? names.join('\n') : '保管處是空的');
    return;
  }
  const messages: Record<string, (r: Record<string, unknown>) => string> = {
    revoke: () => '撤銷了：那台裝置已經斷線',
    'revoke-all': (r) => `撤銷了 ${String(r.revoked)} 台`,
    'set-host': () => '存好了',
    'clear-host': () => '清掉了',
    'set-secret': () => '存好了',
    'mark-closed': () => '標好了',
    'unmark-closed': (r) => (r.unmarked ? '取消了' : '那一天本來就沒有標記'),
  };
  const message = messages[command];
  if (message) { console.log(message(result as Record<string, unknown>)); return; }
  // 第 8 段的指令：伺服器那邊就只回數字、欄位的名稱與型別，照 JSON 印。
  console.log(JSON.stringify(result, null, 2));
}

process.exitCode = await main();
