// 網頁推播（Web Push）：VAPID 簽名（RFC 8292）與內容加密（RFC 8291 的 aes128gcm，RFC 8188）。
// 骨架第 2 段的裝置探針用（docs/tasks/skeleton.md 第 2 段）；只用 Node 內建的 node:crypto，不加套件。
// - VAPID 的金鑰在伺服器啟動時產生、只放在記憶體，關掉就沒了；探針不存任何金鑰。
// - 推播服務的網址（endpoint）帶著裝置的代碼，不寫進 log；呼叫的人只拿到狀態碼與推播服務回的原因代碼。
import { createECDH, createHmac, createCipheriv, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const b64url = (buffer) => Buffer.from(buffer).toString('base64url');
const fromB64url = (text) => Buffer.from(text, 'base64url');

/** P-256 的公鑰（未壓縮，65 個位元組）。 */
function rawPublicKey(jwk) {
  return Buffer.concat([Buffer.from([4]), fromB64url(jwk.x), fromB64url(jwk.y)]);
}

/** 產生一組 VAPID 金鑰：publicKey 是給瀏覽器 applicationServerKey 的 65 個位元組，privateKey 只用來簽名。 */
export function generateVapidKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { publicKey: rawPublicKey(publicKey.export({ format: 'jwk' })), privateKey };
}

/** 從 32 個位元組的私鑰還原一組 VAPID 金鑰（測試用 RFC 的例子）。 */
export function vapidKeysFromPrivate(privateRaw) {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(privateRaw);
  const publicKey = ecdh.getPublicKey();
  const jwk = { kty: 'EC', crv: 'P-256', d: b64url(privateRaw), x: b64url(publicKey.subarray(1, 33)), y: b64url(publicKey.subarray(33)) };
  return { publicKey, privateKey: createPrivateKey({ key: jwk, format: 'jwk' }) };
}

/**
 * Authorization 標頭（RFC 8292）：`vapid t=<JWT>, k=<公鑰>`。aud 是推播服務網址的來源（origin），
 * exp 是 12 小時後（上限 24 小時），sub 是聯絡方式（Apple 要求是 https 網址或 mailto:）。
 */
export function vapidAuthorization({ endpoint, keys, sub, nowSeconds = Math.floor(Date.now() / 1000) }) {
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(JSON.stringify({ aud: new URL(endpoint).origin, exp: nowSeconds + 12 * 3600, sub }));
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${payload}.${b64url(signature)}, k=${b64url(keys.publicKey)}`;
}

const MAX_PLAINTEXT = 4096 - 86 - 1 - 16;

const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/**
 * 照 RFC 8291 加密一則推播的內容，回傳整個要送出的 body（aes128gcm 的檔頭加一個記錄）。
 * uaPublic、authSecret 來自瀏覽器的訂閱（keys.p256dh、keys.auth）。salt 與伺服器這次用的 ECDH 私鑰可以指定（測試用 RFC 的例子），
 * 沒指定就隨機產生。整個 body 不超過 4096 位元組（推播服務保證收的大小，RFC 8030 第 7.2 節）：
 * 檔頭 86（salt 16、記錄大小 4、金鑰長度 1、公鑰 65）＋內容＋結尾的 0x02＋驗證碼 16，所以內容最多 3993 位元組。
 */
export function encryptPayload({ plaintext, uaPublic, authSecret, salt = randomBytes(16), asPrivate }) {
  const content = Buffer.from(plaintext);
  const recordSize = 4096;
  if (content.length > MAX_PLAINTEXT) throw new Error('推播的內容太長');
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('p256dh 不是 65 個位元組的 P-256 公鑰');
  if (authSecret.length !== 16) throw new Error('auth 不是 16 個位元組');
  if (salt.length !== 16) throw new Error('salt 不是 16 個位元組');

  const ecdh = createECDH('prime256v1');
  if (asPrivate) ecdh.setPrivateKey(asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  // RFC 8291 第 3.4 節：先用 auth 與 ECDH 的結果算出 IKM，再照 RFC 8188 用 salt 算出 CEK 與 nonce。
  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(Buffer.concat([content, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(recordSize, 16);
  head.writeUInt8(asPublic.length, 20);
  return Buffer.concat([head, asPublic, ciphertext]);
}

/** 推播服務回的原因只留短的英文代碼（Apple 回 `{"reason":"BadJwtToken"}` 這種），其他的一律不帶回來。 */
function reasonCode(text) {
  try {
    const reason = JSON.parse(text)?.reason;
    return typeof reason === 'string' && /^[A-Za-z]{1,40}$/.test(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 送一則推播。subscription 是瀏覽器 pushSubscription.toJSON() 的樣子。回傳 { status, reason? }，不帶網址與內容；不丟錯
 * （金鑰不對時 reason 是 'encrypt'）。
 * fetchImpl 預設是全域的 fetch；timeoutMs 到了就取消這個請求，回傳 status 0、reason 'timeout'。
 */
export async function sendPush({ subscription, payload, keys, sub, ttlSeconds = 60, timeoutMs = 15000, fetchImpl = fetch }) {
  let body;
  try {
    body = encryptPayload({
      plaintext: JSON.stringify(payload),
      uaPublic: fromB64url(subscription.keys.p256dh),
      authSecret: fromB64url(subscription.keys.auth),
    });
  } catch {
    return { status: 0, reason: 'encrypt' };
  }
  // 自己的計時器（AbortSignal.timeout 的計時器不讓程式等它，假的推播服務在測試裡會讓 Node 22 提早結束）。逾時就取消這個請求，
  // fetch 收到取消後自己結束，這裡回 timeout。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidAuthorization({ endpoint: subscription.endpoint, keys, sub }),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttlSeconds),
        Urgency: 'high',
      },
      body,
      signal: controller.signal,
      // 不跟著轉址：允許清單只檢查第一站，轉到別的位址就當成失敗。
      redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400) return { status: response.status, reason: 'redirect' };
    const text = await response.text().catch(() => '');
    return { status: response.status, reason: response.ok ? undefined : reasonCode(text) };
  } catch {
    return { status: 0, reason: controller.signal.aborted ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}
