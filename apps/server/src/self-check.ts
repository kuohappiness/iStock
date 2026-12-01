// 伺服器的自我檢查（docs/tasks/skeleton.md 第 1 段 1-9）：Windows 的 CI 在「乾淨的部署」（git archive 匯出、
// pnpm install --prod）上用 node.exe 直接執行 .ts 跑這一支。確認：
// - Node 直接執行 TypeScript，經 pnpm 的符號連結引用 workspace 的套件也行；
// - 正式安裝（不含開發用的套件）帶得到說明書檢查要的 Zod；
// - 模擬行情產生得出資料，用 @istock/model 的切法組得出 K 棒；
// - node:sqlite 開得了 WAL 模式的資料庫。
// 只印通過與否和數字，不印路徑、電腦名稱與使用者名稱（docs/tasks/skeleton.md〈共同規則〉）：別的程式丟出的錯誤只印錯誤代碼。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { barsFromTrades, localTextToMicros } from '@istock/model';
import type { MarketData, Trade } from '@istock/model';
import { checkEntryExports, checkManifest } from '@istock/model/manifest';
import * as sim from '@istock/adapter-sim';

export interface CheckResult { name: string; ok: boolean; detail: string }

/** 自己寫的失敗訊息（只有數字與固定的字），照原樣印。 */
class CheckFailed extends Error {}

/** 其他錯誤（檔案系統、SQLite、載入）的訊息常帶本機路徑，可能有使用者名稱：只印錯誤代碼。 */
function safeDetail(error: unknown): string {
  if (error instanceof CheckFailed) return error.message.slice(0, 200);
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[\w.-]{1,40}$/.test(code)) return `錯誤代碼 ${code}`;
  return `${error instanceof Error ? error.name : '不明的錯誤'}（訊息可能帶本機路徑，不印）`;
}

export async function selfCheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const run = async (name: string, fn: () => string | Promise<string>) => {
    try { results.push({ name, ok: true, detail: await fn() }); } catch (error) { results.push({ name, ok: false, detail: safeDetail(error) }); }
  };

  await run('Node 的版本', () => {
    const major = Number(process.versions.node.split('.')[0]);
    if (major !== 26) throw new CheckFailed(`要 Node 26，現在是 ${process.versions.node}`);
    return process.versions.node;
  });

  await run('模擬行情的說明書', () => {
    const manifestUrl = new URL('../manifest.json', import.meta.resolve('@istock/adapter-sim'));
    const result = checkManifest(JSON.parse(readFileSync(fileURLToPath(manifestUrl), 'utf8')));
    if (!result.ok) throw new CheckFailed(result.errors.map((e) => `${e.path}：${e.message}`).join('；'));
    const errors = checkEntryExports(result.manifest, 'server', { ...sim });
    if (errors.length) throw new CheckFailed(errors.map((e) => e.message).join('；'));
    return result.manifest.id;
  });

  await run('模擬行情產生資料、組 1 分 K', async () => {
    const clock = sim.createClock({ kind: 'manual', day: '2026-12-01' }) as sim.ManualClock;
    const out: MarketData[] = [];
    const adapter = sim.createSimAdapter({ config: { ...sim.DEFAULT_CONFIG, instruments: 50 }, clock, emit: (d) => out.push(d) });
    for (const id of ['SIM:A001', 'SIM:A002']) if (!(await adapter.subscribe(id, 'trade')).ok) throw new CheckFailed('訂閱失敗');
    clock.set(localTextToMicros('2026-12-01T09:05:00'));
    adapter.pump();
    const trades = out.filter((e): e is Trade => e.type === 'trade' && e.instrument === 'SIM:A001');
    const bars = barsFromTrades(trades, { instrument: 'SIM:A001', priceDecimals: 2 });
    if (trades.length === 0 || bars.length !== 5) throw new CheckFailed(`成交 ${trades.length} 筆、1 分 K ${bars.length} 根`);
    return `成交 ${trades.length} 筆、1 分 K ${bars.length} 根`;
  });

  await run('node:sqlite（WAL）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'istock-self-check-'));
    try {
      const db = new DatabaseSync(join(dir, 'check.sqlite'));
      const mode = (db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode: string }).journal_mode;
      db.exec('CREATE TABLE t (k INTEGER PRIMARY KEY, v INTEGER NOT NULL)');
      const insert = db.prepare('INSERT INTO t (k, v) VALUES (?, ?)');
      db.exec('BEGIN');
      for (let i = 0; i < 1000; i++) insert.run(i, i * 2);
      db.exec('COMMIT');
      const sum = (db.prepare('SELECT SUM(v) AS s FROM t').get() as { s: number }).s;
      db.close();
      if (mode !== 'wal' || sum !== 999000) throw new CheckFailed(`journal_mode=${mode}、合計 ${sum}`);
      return 'WAL、1,000 列';
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  return results;
}
