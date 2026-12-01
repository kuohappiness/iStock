// 配對與裝置的鑰匙（docs/tasks/skeleton.md 4b 第 1 點；D-004 第 6 點）。
// - 配對碼由管理通道產生：8 個字，只用不會看錯的英文字母與數字（不含 0 O 1 I L）；💡 5 分鐘內有效、只能用一次、輸錯 5 次就作廢；
//   同時只有一組有效，產生新的就作廢舊的。配對碼只回給管理通道，不寫進 log 與輸出。
// - 配對成功發一把 32 位元組的隨機鑰匙，放在 cookie（屬性見 COOKIE）。資料庫只存鑰匙的 SHA-256。
// - 每天（台北的日期，系統時鐘）第一次連上時重設一次 cookie 的期限，同一天第二次不重設。伺服器那邊 💡 400 天沒用的鑰匙失效。
// - 裝置的名稱由伺服器照 User-Agent 與「是不是主畫面 App」產生（例如「iPhone Safari」「iPhone 主畫面 App」），不收使用者打的字：
//   名稱會印在 istock-admin 的輸出，不能帶人名（AGENTS.md〈底線〉）。
// - 撤銷馬上生效：記憶體裡的表先拿掉（之後的請求都是 401），再存進資料庫；告訴聽的人（關 WebSocket、刪推播、取消排著的通知）。
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { localParts } from '@istock/model';
import type { Micros } from '@istock/model';
import type { Logger } from '../core/log.ts';
import type { Storage } from '../storage/storage.ts';
import type { DeviceRecord } from '../storage/userdata-db.ts';

export const COOKIE_NAME = '__Host-istock';
/** 400 天（瀏覽器允許的上限）。 */
export const COOKIE_MAX_AGE = 34_560_000;
export const cookieFor = (key: string) => `${COOKIE_NAME}=${key}; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Strict; Path=/`;

/** 不會看錯的字：拿掉 0 O 1 I L。 */
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const CODE_LENGTH = 8;
const DAY_MICROS = 24 * 3600 * 1_000_000;

export interface DeviceInfo {
  id: string;
  label: string;
  createdAt: Micros;
  lastSeenAt?: Micros | undefined;
  revokedAt?: Micros | undefined;
}

export type PairOutcome = { ok: true; device: DeviceInfo; key: string } | { ok: false };

export interface AuthResult {
  device: DeviceInfo;
  /** 今天第一次連上：回應要帶 Set-Cookie 重設期限。 */
  setCookie?: string | undefined;
}

export interface DeviceRegistryOptions {
  storage: Pick<Storage, 'addDevice' | 'listDevices' | 'revokeDevice' | 'revokeAllDevices' | 'touchDevice'>;
  systemNow: () => Micros;
  log?: Logger | undefined;
  /** 💡 配對碼的有效時間（微秒），預設 5 分鐘。 */
  codeTtlMicros?: number;
  /** 💡 配對碼輸錯幾次作廢，預設 5。 */
  maxCodeFailures?: number;
  /** 💡 鑰匙多久沒用就失效（微秒），預設 400 天。 */
  keyExpiryMicros?: number;
}

export interface DeviceRegistry {
  load(): Promise<void>;
  /** 產生新的配對碼（舊的作廢）。 */
  createPairingCode(): { code: string; expiresAt: Micros };
  pair(code: unknown, label: string): Promise<PairOutcome>;
  /** 從 Cookie 標頭找出裝置；沒有、不對、撤銷了、過期了都是 undefined。 */
  authenticate(cookieHeader: string | undefined): AuthResult | undefined;
  list(): DeviceInfo[];
  revoke(id: string): Promise<boolean>;
  revokeAll(): Promise<string[]>;
  /** 有裝置被撤銷了（撤銷之後馬上呼叫，資料庫還沒存好也一樣）。 */
  onRevoke(listener: (ids: string[]) => void): () => void;
  /** 現在有效的配對碼（給 log 遮蔽用，不給別人）。 */
  secrets(): string[];
}

const hashKey = (key: string) => createHash('sha256').update(key, 'utf8').digest();

/** Cookie 標頭裡的裝置鑰匙（43 個 base64url 字元）；同名的有好幾個時不收。 */
export function readKey(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const found: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === COOKIE_NAME) found.push(part.slice(eq + 1).trim());
  }
  if (found.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(found[0]!)) return undefined;
  return found[0];
}

/** 照 User-Agent 產生裝置的名稱（不帶任何使用者打的字）。 */
export function deviceLabel(userAgent: string | undefined, standalone: boolean): string {
  const ua = userAgent ?? '';
  const kind = /iPad/.test(ua) ? 'iPad'
    : /iPhone/.test(ua) ? 'iPhone'
      : /Android/.test(ua) ? 'Android'
        : /Windows/.test(ua) ? 'Windows'
          : /Macintosh/.test(ua) ? 'Mac'
            : /Linux/.test(ua) ? 'Linux' : '其他裝置';
  if (standalone) return `${kind} 主畫面 App`;
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /(?:Chrome|CriOS)\//.test(ua) ? 'Chrome'
      : /(?:Firefox|FxiOS)\//.test(ua) ? 'Firefox'
        : /Safari\//.test(ua) ? 'Safari' : '瀏覽器';
  return `${kind} ${browser}`;
}

const info = (record: DeviceRecord): DeviceInfo => ({ id: record.id, label: record.label, createdAt: record.createdAt, lastSeenAt: record.lastSeenAt, revokedAt: record.revokedAt });

export function createDeviceRegistry(options: DeviceRegistryOptions): DeviceRegistry {
  const { storage, systemNow, log } = options;
  const codeTtl = options.codeTtlMicros ?? 5 * 60 * 1_000_000;
  const maxFailures = options.maxCodeFailures ?? 5;
  const expiry = options.keyExpiryMicros ?? 400 * DAY_MICROS;
  /** 鑰匙的雜湊（十六進位）→ 裝置；只放沒撤銷的。 */
  const byHash = new Map<string, DeviceRecord>();
  const all = new Map<string, DeviceRecord>();
  const listeners = new Set<(ids: string[]) => void>();
  let code: { value: string; expiresAt: Micros; failures: number } | undefined;

  const today = (micros: Micros) => localParts(micros, 'TWSE').day;

  const dropFromMemory = (ids: readonly string[], at: Micros) => {
    for (const id of ids) {
      const record = all.get(id);
      if (!record || record.revokedAt !== undefined) continue;
      record.revokedAt = at;
      byHash.delete(Buffer.from(record.keyHash).toString('hex'));
    }
  };

  const notify = (ids: string[]) => {
    for (const listener of listeners) {
      try { listener(ids); } catch (error) { log?.error('devices.listener-failed', error); }
    }
  };

  /** 按過幾次全部撤銷：配對存檔的時候有人按了，那一台也算撤銷。 */
  let revokeAllRound = 0;

  return {
    async load() {
      byHash.clear();
      all.clear();
      for (const record of await storage.listDevices()) {
        all.set(record.id, record);
        if (record.revokedAt === undefined) byHash.set(Buffer.from(record.keyHash).toString('hex'), record);
      }
    },

    createPairingCode() {
      let value = '';
      for (let i = 0; i < CODE_LENGTH; i++) value += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      code = { value, expiresAt: systemNow() + codeTtl, failures: 0 };
      log?.info('devices.code-created');
      return { code: value, expiresAt: code.expiresAt };
    },

    async pair(input, label) {
      const now = systemNow();
      const current = code;
      if (!current || now >= current.expiresAt) {
        code = undefined;
        log?.info('devices.pair-rejected', { reason: current ? 'expired' : 'none' });
        return { ok: false };
      }
      const given = Buffer.from(typeof input === 'string' ? input.trim().toUpperCase().slice(0, 64) : '', 'utf8');
      const expected = Buffer.from(current.value, 'utf8');
      const match = given.length === expected.length && timingSafeEqual(given, expected);
      if (!match) {
        current.failures++;
        if (current.failures >= maxFailures) code = undefined;
        log?.info('devices.pair-rejected', { reason: 'wrong', failures: current.failures, voided: code === undefined });
        return { ok: false };
      }
      // 用過就作廢（就算之後存檔失敗）。
      code = undefined;
      const key = randomBytes(32).toString('base64url');
      // 代號用十六進位：base64url 有 1/64 的機會以 `-` 開頭，istock-admin revoke 會把它當成選項（R1-S2）。
      const record: DeviceRecord = { id: randomBytes(9).toString('hex'), label, keyHash: hashKey(key), createdAt: now, lastSeenAt: now };
      const round = revokeAllRound;
      await storage.addDevice(record);
      if (round !== revokeAllRound) {
        // 存檔的時候按了全部撤銷：資料庫裡這一台已經跟著撤銷（寫入照順序），記憶體也一樣，不給鑰匙（R1-S1）。
        all.set(record.id, { ...record, revokedAt: systemNow() });
        log?.info('devices.pair-rejected', { reason: 'revoked-all' });
        return { ok: false };
      }
      all.set(record.id, record);
      byHash.set(Buffer.from(record.keyHash).toString('hex'), record);
      log?.info('devices.paired', { device: record.id });
      return { ok: true, device: info(record), key };
    },

    authenticate(cookieHeader) {
      const key = readKey(cookieHeader);
      if (!key) return undefined;
      const record = byHash.get(hashKey(key).toString('hex'));
      if (!record) return undefined;
      const now = systemNow();
      const last = record.lastSeenAt ?? record.createdAt;
      if (now - last >= expiry) return undefined;
      let setCookie: string | undefined;
      if (today(last) !== today(now)) {
        setCookie = cookieFor(key);
        record.lastSeenAt = now;
        storage.touchDevice(record.id, now).catch((error: unknown) => log?.error('devices.touch-failed', error));
      }
      return { device: info(record), setCookie };
    },

    list: () => [...all.values()].map(info),

    async revoke(id) {
      const record = all.get(id);
      if (!record || record.revokedAt !== undefined) return false;
      const at = systemNow();
      dropFromMemory([id], at);
      notify([id]);
      await storage.revokeDevice(id, at);
      log?.info('devices.revoked', { device: id });
      return true;
    },

    async revokeAll() {
      // 還有效的配對碼一起作廢；正在存檔的那一台由 pair 看 revokeAllRound 撤銷（R1-S1）。
      code = undefined;
      revokeAllRound++;
      const at = systemNow();
      const ids = [...all.values()].filter((r) => r.revokedAt === undefined).map((r) => r.id);
      dropFromMemory(ids, at);
      if (ids.length) notify(ids);
      await storage.revokeAllDevices(at);
      log?.info('devices.revoked-all', { devices: ids.length });
      return ids;
    },

    onRevoke(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    secrets: () => (code ? [code.value] : []),
  };
}
