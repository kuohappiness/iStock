// 測試共用：電腦上原本的 Python 加上假的 finlab 套件（support/fake_finlab），跑真的 istock_finlab.py。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { finlabPlatform, HELPER_SCRIPT } from '../../src/index.ts';

export const SCRIPT = fileURLToPath(HELPER_SCRIPT);
export const FAKE_PACKAGE = fileURLToPath(new URL('./fake_finlab', import.meta.url));

/** 電腦上原本的 Python 的完整路徑（子程序的 PATH 是我們自己列的，找不到 python3 這種短名字）。 */
export const SYSTEM_PYTHON: string = (() => {
  const name = process.platform === 'win32' ? 'python' : 'python3';
  const r = spawnSync(name, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  const path = r.stdout?.trim();
  if (r.status !== 0 || !path) throw new Error(`測試要用電腦上的 ${name}，找不到`);
  return path;
})();

export function tempDir(t: { after(fn: () => void): void }, prefix = 'istock-finlab-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface FakeSpec {
  misbehave?: 'leak' | 'quota' | 'auth' | 'network' | 'hang' | 'crash';
  login?: { ok?: boolean; session?: Record<string, string> };
}

/** 假套件的設定（預設：登入成功、沒有 session，所以要測成功時給 login.session）。 */
export function sampleSpec(over: Partial<FakeSpec> = {}): FakeSpec {
  return { ...over };
}

/** 寫好假套件要讀的設定，回子程序要的環境變數（加在平台的基本環境變數上）。 */
export function fakeEnv(dir: string, spec: FakeSpec): { env: Record<string, string>; record: string; specPath: string } {
  const specPath = join(dir, 'fake-spec.json');
  const record = join(dir, 'fake-record.json');
  writeFileSync(specPath, JSON.stringify(spec));
  return { env: { PYTHONPATH: FAKE_PACKAGE, FAKE_FINLAB_SPEC: specPath, FAKE_FINLAB_RECORD: record, PYTHONDONTWRITEBYTECODE: '1' }, record, specPath };
}

export const readRecord = (path: string): Record<string, unknown> => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : {});

export function helperEnv(home: string, extra: Record<string, string>): Record<string, string> {
  return { ...finlabPlatform().baseEnv(home), ...extra };
}
