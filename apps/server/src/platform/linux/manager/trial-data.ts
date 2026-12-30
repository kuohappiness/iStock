// 資料夾裡是模擬行情試跑的、還是真的（docs/tasks/linux-host.md 第 5 段）：記在 /app/data-source.json，開伺服器之前和這一次的來源比。
// - 模擬換成真的：自己清掉試跑留下來的，使用者不用做。混在一起的話，商品清單與快照到下一次換日都還是假的。
//   要每一項都確定是試跑的才清：記著是模擬（舊版沒記的看行情檔）、行情檔裡全是 SIM、自選股、備註、提醒、畫線也全是、沒有帳務檔。有一項不是就不清、不開，說原因。
// - 真的換成模擬：不開，不動資料。
// - 清到一半斷電：先記「正在清」、做完最後才改成新的來源，重開之後接著清完。
// 留著的：程式、Tailscale 的登入、控制面板的配對、保管處、log。只用 Node 內建的模組：管家在外部套件裝好之前就要開得起來。
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ACCOUNTING_FOLDER, DATABASE_FILE } from '../../../accounting/files.ts';
import { USERDATA_FILE } from '../../../storage/generation.ts';
import { parseObject, writeAtomic } from './files.ts';

export type Source = 'sim' | 'sinopac';
/** 試跑時每天的摘要，清掉之前另外存的。 */
export const TRIAL_SUMMARY = 'trial-summary.txt';

const MARKET_FILE = 'market.sqlite';
const PARTS = ['', '-wal', '-shm'];
/** 模擬的商品是 SIM: 開頭（冒號的下一個字元是分號）。用範圍查、前後分兩次：幾千萬根的表也查得到索引。 */
const IS_SIM = "instrument >= 'SIM:' AND instrument < 'SIM;'";
const NOT_SIM = ["instrument < 'SIM:'", "instrument >= 'SIM;'"];
/** 存成一整段 JSON 的（商品清單、快照）裡面的商品代號。 */
const IDS = /"([A-Z]{2,10}):[^"\s]{1,40}"/g;

/** 檔裡有沒有模擬的、有沒有別的；沒有檔是都沒有。看不懂就丟出錯誤。 */
function look(path: string): { sim: boolean; other: boolean } {
  const found = { sim: false, other: false };
  if (!existsSync(path)) return found;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name);
    for (const table of tables) {
      const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((column) => column.name);
      if (columns.includes('instrument')) {
        const some = (where: string) => db.prepare(`SELECT 1 FROM "${table}" WHERE ${where} LIMIT 1`).get() !== undefined;
        found.other ||= NOT_SIM.some(some);
        found.sim ||= some(IS_SIM);
      } else if (table.endsWith('_cache')) {
        for (const { value } of db.prepare(`SELECT value FROM "${table}"`).iterate() as Iterable<{ value: string }>)
          for (const [, venue] of value.matchAll(IDS)) if (venue === 'SIM') found.sim = true; else found.other = true;
      }
    }
    return found;
  } finally { db.close(); }
}

export interface SettleOptions {
  app: string;
  data: string;
  source: Source;
  /** 換回上一版時要用的備份叫什麼名字：剛換的新版還沒確定開得好。 */
  backup: string | undefined;
  /** 剛從開不好的新版換回來：還原的可能是試跑時的使用者資料。 */
  rolledBack?: boolean;
  diary: { summary(): string[]; clear(): void };
  log(text: string): void;
}

const ASK = '先不要刪任何東西，把這一段貼給幫你裝的人或 AI 看';

/** 開伺服器之前做一次；伺服器要關著。可以開是 undefined，不能開是原因與下一步。 */
export function settleSource({ app, data, source, backup, rolledBack = false, diary, log }: SettleOptions): string | undefined {
  const file = join(app, 'data-source.json');
  let text: string | undefined;
  try { text = readFileSync(file, 'utf8'); } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') return `讀不到這裡放的是哪一種行情的資料，先不開伺服器：${ASK}`; }
  const saved = parseObject(text);
  const save = (value: { source: Source; clearing?: true }) => { writeAtomic(file, JSON.stringify(value)); };
  try {
    if (!saved?.clearing) {
      const was = saved?.source === 'sim' || saved?.source === 'sinopac' ? saved.source : undefined;
      if (was === source) {
        // 換來源之後新版沒開好、換回來：還原的是換來源之前的使用者資料，全是試跑的就再清一次。行情檔是真的，不動。
        if (source === 'sinopac' && rolledBack && onlyTrial(data)) { remove(data, USERDATA_FILE); log('換回上一版時還原的是試跑的自選股：清掉'); }
        return undefined;
      }
      let market;
      try { market = look(join(data, MARKET_FILE)); } catch { return `行情檔看不懂，不知道是模擬的還是真的，先不開伺服器：${ASK}`; }
      const real = was === 'sinopac' || (was === undefined && market.other);
      if (source === 'sim') {
        if (real) return '這裡放的是真的行情與你的資料，不能拿來跑模擬行情，所以先不開伺服器、資料都沒有動：把專案的 ISTOCK_SOURCE 改回 sinopac，重新部署一次';
        save({ source });
        return undefined;
      }
      // 還沒有資料、或本來就是真的（舊版沒有記）。
      if (was === undefined && !market.sim && (market.other || !onlyTrial(data))) { save({ source }); return undefined; }
      const mine = market.other ? '行情檔裡有不是模擬的' : existsSync(join(data, ACCOUNTING_FOLDER, DATABASE_FILE)) ? '裡面有帳務' : notTrial(join(data, USERDATA_FILE));
      if (mine) return `換成真的行情之前要清掉試跑留下的假資料，但是${mine}，所以沒有清、先不開伺服器：${ASK}`;
      writeAtomic(join(app, TRIAL_SUMMARY), diary.summary().map((line) => `${line}\n`).join(''));
      save({ source: 'sim', clearing: true });
    }
    log('換成真的行情：清掉試跑留下的假資料');
    clear(data, backup);
    diary.clear();
    save({ source });
    log('清好了：試跑的行情、自選股與配對過的裝置都不在了；試跑時每天的摘要用 ./istock summary --trial 看');
    return undefined;
  } catch (error) {
    return `換行情來源的準備沒有做完，先不開伺服器（${(error as { code?: string }).code ?? '不明'}，可能空間滿了）：清出空間後重開 istock 這個容器，會接著做`;
  }
}

/** 使用者的資料裡有模擬的股票，而且全都是；看不懂的不算。 */
function onlyTrial(data: string): boolean {
  try { const { sim, other } = look(join(data, USERDATA_FILE)); return sim && !other; } catch { return false; }
}

/** 使用者的資料裡有什麼不是試跑的；全是模擬的就是 undefined。 */
function notTrial(path: string): string | undefined {
  try { return look(path).other ? '自選股、備註、提醒或畫線裡有不是模擬的股票' : undefined; } catch { return '使用者的資料看不懂'; }
}

const remove = (data: string, name: string) => { for (const part of PARTS) rmSync(join(data, `${name}${part}`), { force: true }); };

function clear(data: string, backup: string | undefined): void {
  for (const name of [MARKET_FILE, USERDATA_FILE]) remove(data, name);
  rmSync(join(data, 'backups'), { recursive: true, force: true });
  const updates = join(data, 'update-backups');
  // 換回上一版要用的那一份留著：沒有它，換回來會一直等。
  for (const name of existsSync(updates) ? readdirSync(updates) : []) if (name !== backup) rmSync(join(updates, name), { recursive: true, force: true });
  const folder = openSync(data, 'r');
  try { fsyncSync(folder); } finally { closeSync(folder); }
}
