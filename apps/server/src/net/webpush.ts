// 網頁推播的送出（docs/tasks/skeleton.md 5c 第 4 點）：VAPID 簽名（RFC 8292）與內容加密（RFC 8291 的 aes128gcm，RFC 8188）。
// 從第 2 段的探針（tools/probes/device/webpush.mjs）搬過來，只用 Node 內建的 node:crypto，不加套件。
// - VAPID 的私鑰存在保管處（vault 的 push.vapid-key：32 個位元組的 base64url）。第一次啟動時產生、存進去；Linux 的保管處拒絕存
//   （platform 的 refuse），那時推播關閉。保管處重建、伺服器搬家時金鑰會換：裝置每次打開比對公鑰，不一樣就重新訂閱（5-18）。
// - 推播服務的網址帶著裝置的代碼，不寫進 log。
import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { PushSubscriptionRecord } from '../storage/userdata-db.ts';
import { isPushEndpoint, PUSH_TTL_SECONDS } from './push.ts';
import type { PushTransport } from './push.ts';

/** VAPID 的 sub：不含個資的 https 網址（Apple 要求是網址或 mailto:），用這個專案公開的 repo（和第 2 段的探針一樣）。 */
export const VAPID_CONTACT = 'https://github.com/kuohappiness/iStock';
/** 保管處裡的名稱。 */
export const VAPID_VAULT_NAME = 'push.vapid-key';

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const fromB64url = (text: string) => Buffer.from(text, 'base64url');
const hmac = (key: Uint8Array, data: Uint8Array) => createHmac('sha256', key).update(data).digest();

export interface VapidKeys {
  /** 未壓縮的 P-256 公鑰（65 個位元組），給瀏覽器的 applicationServerKey。 */
  publicKey: Buffer;
  privateKey: KeyObject;
}

/** 從 32 個位元組的私鑰還原一組 VAPID 金鑰。 */
export function vapidKeysFromPrivate(privateRaw: Uint8Array): VapidKeys {
  if (privateRaw.length !== 32) throw new Error('VAPID 的私鑰要是 32 個位元組');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(privateRaw);
  const publicKey = ecdh.getPublicKey();
  const jwk = { kty: 'EC', crv: 'P-256', d: b64url(privateRaw), x: b64url(publicKey.subarray(1, 33)), y: b64url(publicKey.subarray(33)) };
  return { publicKey, privateKey: createPrivateKey({ key: jwk, format: 'jwk' }) };
}

/** 新的私鑰（32 個位元組，base64url），存進保管處用。 */
export function newVapidPrivate(): string {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  // 私鑰可能少於 32 個位元組（開頭是 0）：補齊。
  const raw = ecdh.getPrivateKey();
  return b64url(Buffer.concat([Buffer.alloc(32 - raw.length), raw]));
}

/**
 * Authorization 標頭（RFC 8292）：`vapid t=<JWT>, k=<公鑰>`。aud 是推播服務網址的來源（origin），
 * exp 是 12 小時後（上限 24 小時），sub 是聯絡方式。
 */
export function vapidAuthorization(options: { endpoint: string; keys: VapidKeys; sub: string; nowSeconds: number }): string {
  const header = b64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64url(Buffer.from(JSON.stringify({ aud: new URL(options.endpoint).origin, exp: options.nowSeconds + 12 * 3600, sub: options.sub })));
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key: options.keys.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${payload}.${b64url(signature)}, k=${b64url(options.keys.publicKey)}`;
}

/** 檔頭 86（salt 16、記錄大小 4、金鑰長度 1、公鑰 65）＋內容＋結尾的 0x02＋驗證碼 16，整個不超過 4096。 */
export const MAX_PLAINTEXT = 4096 - 86 - 1 - 16;

/**
 * 照 RFC 8291 加密一則推播的內容，回傳整個要送出的 body。uaPublic、uaAuth 來自瀏覽器的訂閱（keys.p256dh、keys.auth）。
 * salt 與伺服器這次用的 ECDH 私鑰可以指定（測試用 RFC 的例子），沒指定就隨機產生。
 */
export function encryptPayload(options: { plaintext: Uint8Array; uaPublic: Uint8Array; uaAuth: Uint8Array; salt?: Uint8Array; asPrivate?: Uint8Array }): Buffer {
  const { plaintext, uaPublic, uaAuth } = options;
  const salt = options.salt ?? randomBytes(16);
  if (plaintext.length > MAX_PLAINTEXT) throw new Error('推播的內容太長');
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('p256dh 不是 65 個位元組的 P-256 公鑰');
  if (uaAuth.length !== 16) throw new Error('auth 不是 16 個位元組');
  if (salt.length !== 16) throw new Error('salt 不是 16 個位元組');
  const ecdh = createECDH('prime256v1');
  if (options.asPrivate) ecdh.setPrivateKey(options.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  // RFC 8291 第 3.4 節：先用 auth 與 ECDH 的結果算出 IKM，再照 RFC 8188 用 salt 算出 CEK 與 nonce。
  const prkKey = hmac(uaAuth, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  Buffer.from(salt).copy(head, 0);
  head.writeUInt32BE(4096, 16);
  head.writeUInt8(asPublic.length, 20);
  return Buffer.concat([head, asPublic, ciphertext]);
}

/**
 * 真的送出去的那一段：每個訂閱各自加密、簽 VAPID，用 fetch 送；不跟著轉址走（4-15），帶 TTL（4b）。
 * 加密失敗（訂閱的金鑰壞了）、端點不合法、推播服務回 4xx（429 以外）算 rejected，不重送；
 * 逾時、連不上、5xx、429 算 failed，帶期限的會重送（push.ts）。
 */
export function webPushTransport(options: { keys: VapidKeys; sub?: string; nowSeconds?: () => number; fetchImpl?: typeof fetch; timeoutMs?: number }): PushTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  return async (subscription: PushSubscriptionRecord, payload: Uint8Array) => {
    if (!isPushEndpoint(subscription.endpoint)) return 'rejected';
    let body: Buffer;
    try {
      body = encryptPayload({ plaintext: payload, uaPublic: fromB64url(subscription.p256dh), uaAuth: fromB64url(subscription.auth) });
    } catch {
      return 'rejected';
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    try {
      const response = await fetchImpl(subscription.endpoint, {
        method: 'POST',
        body,
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Authorization: vapidAuthorization({ endpoint: subscription.endpoint, keys: options.keys, sub: options.sub ?? VAPID_CONTACT, nowSeconds: nowSeconds() }),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(PUSH_TTL_SECONDS),
          Urgency: 'high',
        },
      });
      await response.body?.cancel().catch(() => undefined);
      if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') return 'redirect';
      if (response.status === 404 || response.status === 410) return 'gone';
      if (response.ok) return 'sent';
      return response.status >= 400 && response.status < 500 && response.status !== 429 ? 'rejected' : 'failed';
    } catch {
      return 'failed';
    } finally {
      clearTimeout(timer);
    }
  };
}
