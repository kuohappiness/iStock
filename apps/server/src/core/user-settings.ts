// 跟著人走的設定（docs/tasks/ma-lines.md 3.8）：正本在 userdata.sqlite，讀寫都經過儲存的背景執行緒。
// 裝置用 GET /api/settings 拿整份（連上、重新連上時），用 WebSocket 的 setting.put 改一筆；改好之後推給所有連著的裝置（onChange）。
// 同一個鍵兩台同時改，後到的算數；被拒絕的（鍵或值不合、超過上限）什麼都不改、不推。
import { checkUserSetting } from '@istock/model';
import type { UserSettingChange, UserSettingResult, UserSettings } from '@istock/model';
import type { Storage } from '../storage/storage.ts';
import type { Logger } from './log.ts';

export interface UserSettingsService {
  get(): Promise<UserSettings>;
  put(key: string, value: unknown): Promise<UserSettingResult>;
  onChange(listener: (change: UserSettingChange) => void): () => void;
}

export function createUserSettingsService(options: { storage: Pick<Storage, 'userSettings' | 'putUserSetting'>; log?: Logger | undefined }): UserSettingsService {
  const listeners = new Set<(change: UserSettingChange) => void>();
  return {
    get: () => options.storage.userSettings(),
    async put(key, value) {
      // 先在這裡看一次（背景執行緒裡還會再看）：不合的不送過去，太深的值傳不過執行緒之間。
      const code = checkUserSetting(key, value);
      if (code) { options.log?.info('settings.rejected', { code }); return { ok: false, code }; }
      const { result, change } = await options.storage.putUserSetting(key, value);
      if (!result.ok) { options.log?.info('settings.rejected', { code: result.code }); return result; }
      if (change) {
        for (const listener of listeners) {
          try { listener(change); } catch (error) { options.log?.error('settings.listener-failed', error); }
        }
      }
      return result;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
