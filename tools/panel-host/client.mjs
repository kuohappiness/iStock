// 和主機的管家說話（docs/tasks/results/linux-host.md〈給面板的用法〉）：一個動作一個 HTTPS 的 POST，經私人網路。
// - 只連 https、私人網路的名稱（*.ts.net）、8443；憑證一定要對，錯了就不送任何東西（鑰匙在標頭裡）。不跟著轉址。
// - 每個動作回 { ok: true, result } 或 { ok: false, code, error }，不丟例外。沒連上的代碼是 unreachable，憑證不對是 bad-cert，
//   其他照主機說的；error 是可以直接給人看的一句話，不帶網址與鑰匙。
import { createReadStream, createWriteStream, openSync, statSync, unlinkSync } from 'node:fs';
import { request } from 'node:https';
import { pipeline } from 'node:stream/promises';

const PORT = '8443';
/** 一般的回答最多多大：最大的是 K 棒的清單。 */
const ANSWER_MAX = 8 * 1024 * 1024;
/** 等多久沒有任何動靜就算斷了。停止要停乾淨才回答，最久約 1 分半。 */
const QUIET_MS = { status: 10_000, stop: 150_000, standby: 150_000, 'in-use': 150_000, import: 150_000, 'import-discard': 150_000, 'use-this-data': 150_000,
  // 主機要解開、重新加密整份帳務才開始回答；管家自己最多等 10 分鐘。
  'accounting-backup': 660_000, 'accounting-merge': 660_000, 'accounting-put': 150_000 };
const QUIET_DEFAULT_MS = 60_000;

const no = (code, error) => ({ ok: false, code, error });

/** `./istock panel` 印的網址。對的話回 https://<名稱>:8443，不對是 undefined。 */
export function parseAddress(text) {
  if (typeof text !== 'string' || text.length > 300) return undefined;
  let url;
  try { url = new URL(text.trim()); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.port !== PORT || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined;
  if (!/^(?:[a-z0-9-]+\.)+ts\.net$/.test(url.hostname)) return undefined;
  return url.origin;
}

const STATUS = {
  401: ['bad-key', '主機不認得這個控制面板：可能被撤銷了，要重新連接'],
  403: ['refused', '主機拒絕了這個連線'],
  421: ['wrong-host', '主機的網址換了：要重新連接'],
  429: ['too-many', '錯太多次，主機先擋著：過 10 分鐘再試'],
  502: ['not-ready', '主機的 iStock 還沒開好：等一下再試'],
  503: ['not-serving', '主機的私人網路設定不對：到主機上看 istock 的記錄'],
};

/** 自己停下來時回什麼：signal 的 reason（使用者要做別的，或太久了）。 */
export const stopped = ({ reason }) => (reason?.ok === false ? reason : no('stopped', '做到一半先停下來了'));

/** 連不上的原因：憑證不對和沒連上要分開，前者可能有人假冒。 */
function failure(error, signal) {
  if (signal?.aborted) return stopped(signal);
  const code = `${error?.code ?? ''}`;
  if (/^(?:ERR_TLS|CERT_|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_MISMATCH)/.test(code)) return no('bad-cert', '主機的憑證不對，沒有連上：先不要用，確認網址是不是主機印出來的那一個');
  return no('unreachable', '連不到主機');
}

/**
 * @param {{ address: string, key?: string, tls?: object }} options address 是 parseAddress 給的；tls 測試才用（自己的 CA、自己的解析）。
 */
export function createClient({ address, key, tls = {}, quietMs }) {
  /** 送出去，等到回答的開頭。body 是字串或 { file }。signal 停下來時整條連線切斷。 */
  const open = (action, body, type, signal) => new Promise((resolve, reject) => {
    const size = typeof body === 'string' ? Buffer.byteLength(body) : statSync(body.file).size;
    const req = request(`${address}/${action}`, {
      ...tls, method: 'POST', agent: false, rejectUnauthorized: true, signal,
      headers: { 'Content-Type': type, 'Content-Length': String(size), ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    }, resolve);
    req.setTimeout(quietMs ?? QUIET_MS[action] ?? QUIET_DEFAULT_MS, () => { req.destroy(Object.assign(new Error('quiet'), { code: 'ETIMEDOUT' })); });
    req.on('error', reject);
    if (typeof body === 'string') req.end(body);
    // 對方先回答、不收完時 pipeline 會失敗：已經有回答就看回答。
    else pipeline(createReadStream(body.file), req).catch(reject);
  });

  const read = async (res) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
      size += chunk.length;
      if (size > ANSWER_MAX) { res.destroy(); return no('bad-answer', '主機的回答看不懂'); }
      chunks.push(chunk);
    }
    if (res.statusCode !== 200 && res.statusCode !== 409 && res.statusCode !== 400 && res.statusCode !== 404) return no(...(STATUS[res.statusCode] ?? ['bad-answer', `主機的回答看不懂（${res.statusCode}）`]));
    let answer;
    try { answer = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 下面 */ }
    if (res.statusCode === 200 && answer?.ok === true) return { ok: true, result: answer.result };
    if (answer?.ok === false && typeof answer.code === 'string' && typeof answer.error === 'string') return no(answer.code, answer.error);
    return no('bad-answer', '主機的回答看不懂：主機或電腦的版本可能太舊');
  };

  const call = async (action, args = {}, { signal } = {}) => {
    try { return await read(await open(action, JSON.stringify(args), 'application/json', signal)); } catch (error) { return failure(error, signal); }
  };
  return {
    call,
    /** 把一個檔送上去（使用者資料包）。 */
    async upload(action, file, { signal } = {}) {
      try { return await read(await open(action, { file }, 'application/octet-stream', signal)); } catch (error) { return failure(error, signal); }
    },
    /** 拿一個檔，存成 target（不能已經有）；長度不對、斷線就把它拿掉。最多 max 個位元組。 */
    async download(action, args, target, max, { signal } = {}) {
      let made = false;
      try {
        const res = await open(action, JSON.stringify(args), 'application/json', signal);
        if (res.statusCode !== 200) return await read(res);
        const size = Number(res.headers['content-length']);
        if (res.headers['content-type'] !== 'application/octet-stream' || !Number.isSafeInteger(size) || size > max) { res.destroy(); return no('bad-answer', '主機的回答看不懂'); }
        const fd = openSync(target, 'wx', 0o600);
        made = true;
        // 長度不到時 Node 會丟 ECONNRESET（aborted）。
        await pipeline(res, createWriteStream(target, { fd }));
        return { ok: true, result: { bytes: size } };
      } catch (error) {
        if (made) try { unlinkSync(target); } catch { /* 已經不在 */ }
        return ['ENOSPC', 'EEXIST', 'EACCES', 'EPERM', 'ENOENT'].includes(error?.code) ? no('disk', `存不進這台電腦（${error.code}）`) : failure(error, signal);
      }
    },
  };
}
