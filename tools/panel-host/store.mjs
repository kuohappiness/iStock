// 控制面板記在這台電腦、這個帳號的東西：主機的網址與鑰匙、兩邊的資料各是第幾代、還沒撤銷的裝置、K 棒的資料夾。
// %APPDATA%\iStock\host-<服務>.json；鑰匙用 DPAPI 加密（換一個帳號、換一台電腦都解不開）。備份、記錄檔、暫時的檔在
// %LOCALAPPDATA%\iStock\host-<服務>\。只有一個程式寫（控制面板同一個服務只開一個），先寫暫存檔再換名。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runDpapi } from '../../apps/server/src/platform/windows/vault.ts';
import { isGeneration } from '../../apps/server/src/storage/generation.ts';
import { parseAddress } from './client.mjs';

/** Windows 的 DPAPI，範圍是目前的帳號。 */
export const dpapi = {
  protect: async (text) => (await runDpapi('Protect', [Buffer.from(text, 'utf8').toString('base64')]))[0],
  unprotect: async (text) => Buffer.from((await runDpapi('Unprotect', [text]))[0], 'base64').toString('utf8'),
};

const EMPTY = {
  /** { address, key（加密過的）, id } */
  host: undefined,
  /** 中斷連接時留著上一台是哪一台（網址的雜湊）：再連回同一台，下面記的都還算數。 */
  was: undefined,
  /** 主機的資料是第幾代；沒看過是 undefined。 */
  hostGeneration: undefined,
  /** 這台電腦的資料是第幾代；沒看過是 undefined。 */
  pcGeneration: undefined,
  /** 上面那一代是和現在這台主機換過來的。換了一台主機就不算數：兩台主機的世代不能互比。 */
  pcCounts: false,
  /** 送出「放進這台電腦」、還不知道做了沒：那時聽過最新的是第幾代；知道了是 undefined。 */
  unsure: undefined,
  /** 聽過最新的是第幾代。 */
  newest: 0,
  /** 上次看到時，主機是不是只用模擬行情試跑。 */
  trial: false,
  /** 換到一半的那件事：面板中途被關掉才會留下來。 */
  moving: undefined,
  /** K 棒原本由這台電腦匯出與上傳，要換給主機、還沒換成過：這段時間開這台電腦，都把備援的記號拿掉（storage/standby.ts）。 */
  uploads: false,
  /** 還沒撤銷到的裝置。 */
  revoke: { host: [], pc: [] },
  /** 上次看到的裝置清單（那一台關著時用）。 */
  devices: { host: undefined, pc: undefined },
  /** 同步 K 棒：{ dir, files, at, copied, bytes } */
  kbars: undefined,
  /** 上次拿記錄檔的時間。 */
  logsAt: undefined,
  /** 上次連上主機的時間。 */
  seenAt: undefined,
  /**
   * 帳務（books.mjs）。code：使用者說收好了復原碼的是哪一把備份鑰匙；pc：這台電腦上有帳務；fresh：電腦上的可能還有沒放進主機的；
   * todo：還沒合成的那一次 { to, code, error, ask? }；confirm：哪一邊合併之後還沒確認是哪個帳戶。
   */
  books: { code: undefined, pc: false, fresh: false, todo: undefined, confirm: { host: false, pc: false } },
  /** 使用者看過的那一次更新失敗：同一次不再提。 */
  ack: undefined,
};

const DEVICE_ID = /^[0-9a-f]{18}$/;
const ids = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string' && DEVICE_ID.test(id)) : []);
const time = (value) => (Number.isSafeInteger(value) ? value : undefined);

const count = (value) => Number.isSafeInteger(value) && value >= 0;
const isAsk = (list) => Array.isArray(list) && list.every((one) => typeof one?.account === 'string' && count(one.same) && count(one.differ));
function cleanBooks(books) {
  const todo = books?.todo;
  return {
    code: /^[0-9a-f]{16}$/.test(books?.code) ? books.code : undefined, pc: books?.pc === true, fresh: books?.fresh === true,
    todo: ['host', 'pc'].includes(todo?.to) && typeof todo.code === 'string' && typeof todo.error === 'string'
      ? { to: todo.to, code: todo.code, error: todo.error, ...(['held', 'backup'].includes(todo.from) ? { from: todo.from } : {}), ...(['missing', 'damaged'].includes(todo.restored) ? { restored: todo.restored } : {}), ...(isAsk(todo.ask) ? { ask: todo.ask.map(({ account, same, differ }) => ({ account, same, differ })) } : {}) } : undefined,
    confirm: { host: books?.confirm?.host === true, pc: books?.confirm?.pc === true },
  };
}

/** 讀進來的只收看得懂的：檔壞了、被改過都不會讓面板打不開。 */
function clean(data) {
  const host = data?.host;
  const kbars = data?.kbars;
  return {
    ...EMPTY,
    host: host && parseAddress(host.address) && typeof host.key === 'string' && typeof host.id === 'string' ? { address: parseAddress(host.address), key: host.key, id: host.id } : undefined,
    was: /^[0-9a-f]{64}$/.test(data?.was) ? data.was : undefined,
    hostGeneration: isGeneration(data?.hostGeneration) ? data.hostGeneration : undefined,
    trial: data?.trial === true,
    moving: ['take-over', 'hand-back', 'start-pc', 'books-host'].includes(data?.moving) ? data.moving : undefined,
    pcGeneration: isGeneration(data?.pcGeneration) ? data.pcGeneration : undefined,
    pcCounts: data?.pcCounts === true,
    unsure: isGeneration(data?.unsure) ? data.unsure : undefined,
    newest: isGeneration(data?.newest) ? data.newest : 0,
    uploads: data?.uploads === true,
    revoke: { host: ids(data?.revoke?.host), pc: ids(data?.revoke?.pc) },
    devices: { host: Array.isArray(data?.devices?.host) ? data.devices.host : undefined, pc: Array.isArray(data?.devices?.pc) ? data.devices.pc : undefined },
    kbars: kbars && typeof kbars.dir === 'string' ? { dir: kbars.dir, files: kbars.files && typeof kbars.files === 'object' ? kbars.files : {}, at: time(kbars.at), copied: time(kbars.copied), bytes: time(kbars.bytes) } : undefined,
    books: cleanBooks(data?.books),
    logsAt: time(data?.logsAt),
    seenAt: time(data?.seenAt),
    ack: typeof data?.ack === 'string' ? data.ack : undefined,
  };
}

/** 分得出是不是同一台主機，又看不出網址。 */
export const hostId = (address) => createHash('sha256').update(address).digest('hex');

/** 兩個位置；少了環境變數（不是 Windows）就丟錯誤。 */
export function placesFor(service, env) {
  if (!env.APPDATA || !env.LOCALAPPDATA) throw new Error('找不到這個帳號的資料夾');
  return { file: join(env.APPDATA, 'iStock', `host-${service}.json`), folder: join(env.LOCALAPPDATA, 'iStock', `host-${service}`) };
}

export function openStore({ file, protection = dpapi }) {
  let data;
  try { data = clean(JSON.parse(readFileSync(file, 'utf8'))); } catch { data = clean(undefined); }
  const save = (change) => {
    const next = { ...data, ...change };
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
    // 存進去了才算：不然畫面說的和重開之後不一樣。
    data = next;
  };
  /** 之後還會再知道一次的：存不進去就先記在記憶體裡，不能讓後面的事（跟主機說在用）跟著不做。 */
  const note = (change) => { try { save(change); } catch { data = { ...data, ...change }; } };
  return {
    get data() { return data; },
    save,
    note,
    /** 主機說它是第幾代、聽過第幾代。試跑的不算數：那不是使用者的資料。 */
    heard({ generation, newest }, trial) {
      const next = trial ? { trial } : { trial, hostGeneration: isGeneration(generation) ? generation : data.hostGeneration, newest: Math.max(data.newest, ...[generation, newest].filter(isGeneration)) };
      // 主機的比這台電腦給過它的新：換成過了，K 棒由主機做。試跑的沒有世代。
      if (data.pcCounts && next.hostGeneration > data.pcGeneration) next.uploads = false;
      if (Object.keys(next).some((name) => next[name] !== data[name])) note(next);
    },
    /** 鑰匙加密好了才一次存：做不成時上一台的都還在。 */
    async saveHost({ address, key, id }, change) { const kept = await protection.protect(key); save({ ...change, host: { address, key: kept, id } }); },
    /** 解開鑰匙；解不開（換了帳號、檔被搬過來）是 undefined。 */
    async hostKey() { try { return data.host && await protection.unprotect(data.host.key); } catch { return undefined; } },
  };
}
