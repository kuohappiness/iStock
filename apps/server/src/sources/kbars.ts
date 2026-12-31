// K 棒資料模組（docs/tasks/twse-tpex-adapter.md 3.9、3.10，P7）：把洗乾淨的日 K 與價格調整匯出成一個 SQLite 檔，
// 新安裝的伺服器與其他專案都能直接用。
// - 只收官方有的，或能和官方日 K 對得上的（3.9，使用者 2026-12-07 同意）；匯出的檔裡沒有來源欄。
// - 完整檔（full）與每天的更新檔（update，只含上次之後的日 K、往前 💡 30 天的事件）；manifest.json 記每個檔的版本、雜湊與大小。
// - 檔放在資料夾的 kbars/ 底下（只有服務讀得到）；上傳到哪裡另外做。
// 管理指令：kbars-export [full]、kbars-import <檔> [sha256]、kbars-status。自動：交易所的資料補完之後出一個更新檔。
// 1 分 K（docs/tasks/minute-kbars.md 3.7、3.8）：一個月一個檔（kbars-minute.ts），收集寫過的月份重出；上傳之前先同步到使用者指定的資料夾
// （kbars-mirror.ts）。管理指令：kbars-minute-export [month]、kbars-mirror <資料夾|off>。
// 除權息公告（kbars-dividends.ts）：跟著同步、上傳與拿回來。
// 換機器（docs/tasks/linux-host.md 3.5、第 5 段）：kbars-restore 從私人 repo 把檔拿回來接著做；kbars-standby 是主機的備援，不匯出、不同步、不上傳；
// repo 上的清單不是這一台放的就不上傳，不會用短的蓋掉別台傳上去的。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { Bar, CorporateAction, Instrument } from '@istock/sdk';
import { addDays, isTradingDayText, localParts, localToMicros } from '@istock/sdk';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';
import { createPublisher, isRepoName, MissingFileError, PublishError } from './kbars-publish.ts';
import type { PublishFetch } from './kbars-publish.ts';
import { exportMinuteMonth, fileMinuteBars, importMinuteFile, isMonth, MINUTE_FORMAT, MINUTE_FORMAT_VERSION, MinuteExportError, minuteFileName, minuteKeepFrom } from './kbars-minute.ts';
import type { MinuteFile } from './kbars-minute.ts';
import { checkMirrorDir, keepUnlisted, listedFiles, MirrorError, mirrorFiles, removeFile, sha256File } from './kbars-mirror.ts';
import { fetchFile, fetchLatest } from './kbars-restore.ts';
import { DIVIDENDS_FILE, DIVIDENDS_MAX, DividendsError, dividendsState, exportDividends, intact, isNewer, NEWER, rightSection } from './kbars-dividends.ts';
import type { DividendsSection } from './kbars-dividends.ts';
import { NOTICE_FILE_FORMAT } from '../storage/notices-db.ts';
import { clearMinuteDirty, markMinuteDirty, minuteDirty } from './minute-dirty.ts';
import { STANDBY_SETTING } from '../storage/standby.ts';

export { sha256File };

/** 匯入資料模組時記的來源：和交易所一樣優先（market-db 的 barRank、actionRank）。 */
export const KBARS_SOURCE = 'kbars';
export const KBARS_FORMAT = 'istock-kbars';
export const KBARS_FORMAT_VERSION = 1;
const OFFICIAL = new Set(['exchange', KBARS_SOURCE]);
const EVENTS_OVERLAP_DAYS = 30;
const VENUES = new Set(['TWSE', 'TPEX']);
/** 上次為了哪一次交易所補完出過更新檔（exchange.status 的 lastSuccessAt）。 */
const CHECKED_SETTING = 'kbars.checkedSync';

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE instrument (instrument TEXT PRIMARY KEY, venue TEXT NOT NULL, symbol TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, price_decimals INTEGER NOT NULL);
CREATE TABLE bar_1d (
  instrument TEXT NOT NULL, trading_day TEXT NOT NULL,
  open INTEGER NOT NULL, high INTEGER NOT NULL, low INTEGER NOT NULL, close INTEGER NOT NULL, volume INTEGER NOT NULL, turnover INTEGER,
  PRIMARY KEY (instrument, trading_day)
) WITHOUT ROWID;
CREATE TABLE corporate_action (
  instrument TEXT NOT NULL, trading_day TEXT NOT NULL, prev_close INTEGER NOT NULL, reference_price INTEGER NOT NULL, kind TEXT,
  PRIMARY KEY (instrument, trading_day)
) WITHOUT ROWID;
`;

export interface KbarsFile {
  name: string;
  kind: 'full' | 'update';
  /** update：這天之後的日 K（不含）；full：沒有。 */
  after?: string;
  through: string;
  /** 每個市場的最後一根日 K（兩個市場公布的時間不一樣，下一個更新檔各自從這裡接）。 */
  throughByVenue: Record<string, string>;
  sha256: string;
  bytes: number;
  instruments: number;
  bars: number;
  actions: number;
  generatedAt: string;
}

export interface KbarsManifest {
  format: typeof KBARS_FORMAT;
  formatVersion: number;
  /** 最新的完整檔，與它之後依序的更新檔。 */
  full?: KbarsFile;
  updates: KbarsFile[];
  /** 1 分 K：一個月一個檔，照月份排（docs/tasks/minute-kbars.md 3.7）。只讀日 K 的程式不看這一段。 */
  minute?: { formatVersion: number; files: MinuteFile[] };
  /** 除權息公告（kbars-dividends.ts）：一個檔。 */
  dividends?: DividendsSection;
}

/** 3.9：日 K 只收官方的；事件收官方的，其他來源的要前一根官方日 K 的收盤等於前收、參考價低於前收。 */
export function selectForPack(bars: readonly Bar[], actions: readonly CorporateAction[]): { bars: Bar[]; actions: CorporateAction[] } {
  const official = bars.filter((b) => OFFICIAL.has(b.source)).sort((a, b) => a.start - b.start);
  const kept: CorporateAction[] = [];
  for (const a of actions) {
    if (OFFICIAL.has(a.source)) { kept.push(a); continue; }
    if (a.source === 'core' || a.referencePrice >= a.prevClose) continue;
    let prev: Bar | undefined;
    for (const b of official) { if (b.tradingDay < a.tradingDay) prev = b; else break; }
    if (prev && prev.close === a.prevClose) kept.push(a);
  }
  return { bars: official, actions: kept.sort((x, y) => (x.tradingDay < y.tradingDay ? -1 : 1)) };
}

/** 空間滿了：檔案系統說的，或 SQLite 說的（SQLITE_FULL；從背景執行緒傳回來只剩文字）。 */
const isFull = (error: unknown) => (error as { code?: unknown }).code === 'ENOSPC' || (error instanceof Error && error.message === 'database or disk is full');
const yieldNow = () => new Promise<void>((r) => setImmediate(r));

/** 給使用者看的錯誤（訊息裡沒有路徑）；其他的只回錯誤的種類。 */
class KbarsError extends Error {}
/** 上一次出的 1 分 K 檔不見了或壞了。 */
class OldFileError extends Error {}

export interface KbarsOptions {
  /** 微秒。 */
  systemNow?: () => number;
  autoStart?: boolean;
  checkEveryMs?: number;
  /** fn 回傳的 promise 在這次檢查看完（開始了一輪，或決定不跑）時完成，不等那一輪做完。 */
  setTimer?: (fn: () => Promise<void>, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** 交易所的資料正在補：這時候不匯出（還沒補完的日子會漏進更新檔之外）。 */
  exchangeBusy?: () => Promise<boolean>;
  /** 測試：假的 GitHub。 */
  publishFetch?: PublishFetch;
  /** 1 分 K 正在收集：這時候不出 1 分 K 的檔（收集與匯出不同時跑）。 */
  minuteBusy?: () => boolean;
}

/** 放在哪個私人 repo（owner/name），與上傳過的檔名。 */
const REPO_SETTING = 'kbars.repo';
const PUBLISHED_SETTING = 'kbars.published';
/** 上傳過的裡面的一筆：repo 上沒有能拿的除權息公告（沒有、不見了、壞了），這一台的可以放上去。 */
const DIVIDENDS_LOST = `${DIVIDENDS_FILE}#lost`;
const TOKEN_NAME = 'github.kbars-token';
/** 同步的資料夾，與上一次同步確認過的檔（{ dir, files: 檔名 → sha256, last }）。 */
const MIRROR_SETTING = 'kbars.mirror';
const MIRROR_STATE = 'kbars.mirrorState';
/** 上傳過的 manifest 的 sha256（沒變就不重傳）。 */
const PUBLISHED_MANIFEST = 'kbars.publishedManifest';
/** 正要放上去的 manifest 的 sha256：放好了、還沒記下來就停掉時，也認得是自己放的。 */
const PUBLISHING_MANIFEST = 'kbars.publishingManifest';
/** 從 repo 拿回來還沒做完：{ repo, imported: 寫進資料庫的檔的 sha256 }。 */
const RESTORE_SETTING = 'kbars.restore';
/** 上一次拿完了：{ at, files }。 */
const RESTORED_SETTING = 'kbars.restored';
const sha256Of = (text: string) => createHash('sha256').update(text).digest('hex');
/** 官方日 K 還沒公布、這次沒出完的 1 分 K 月份，與當時交易所最後補完的時間：交易所又補完一次才再出（不每 10 分鐘整個月重出）。 */
const MINUTE_PENDING = 'kbars.minutePending';
/** 被強制結束時留下的匯出暫存檔（.export-*.sqlite、.export-1m-*.sqlite）。 */
const STALE_EXPORT = /^\.export-.*\.sqlite$/;

export function kbarsCommands(host: CommandHost, options: KbarsOptions = {}): Record<string, AdminCommand> {
  return createKbars(host, options).commands;
}

export function createKbars(host: CommandHost, options: KbarsOptions = {}): { commands: Record<string, AdminCommand>; busy(): boolean } {
  const dir = join(host.dataDir, 'kbars');
  const manifestFile = join(dir, 'manifest.json');
  const now = options.systemNow ?? (() => Date.now() * 1000);
  let job: { what: string; file?: string; startedAt: number; done?: number; total?: number; result?: unknown; error?: string } | undefined;
  let running = false;
  let stopping = false;
  let current: Promise<void> | undefined;
  let timer: unknown;
  host.onStop(async () => {
    stopping = true;
    if (timer !== undefined) (options.clearTimer ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(timer);
    await current;
  });

  /**
   * 讀 manifest：沒有就是空的；有但讀不懂就丟錯，不當成空的（當成空的會出一份少了 1 分 K 那一段的新 manifest，
   * 同步時把使用者資料夾裡的 1 分 K 檔當成多的）。
   */
  const loadManifest = (): KbarsManifest => {
    let text: string;
    try { text = readFileSync(manifestFile, 'utf8'); } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') {
        // 不見了、資料夾裡卻還有出過的檔：一樣不當成空的（被誤刪時，下一次完整檔會少掉 1 分 K 那一段）。
        let left = false;
        try { left = readdirSync(dir).some((n) => /^kbars-.+\.sqlite$/.test(n)); } catch { /* 沒有資料夾 */ }
        if (left) throw new KbarsError('kbars/manifest.json 不見了，資料夾裡卻還有出過的檔：先從同步的資料夾或私人 repo 拿回一份放回去；都沒有的話，刪掉服務資料夾 kbars/ 裡的檔再重出');
        return { format: KBARS_FORMAT, formatVersion: KBARS_FORMAT_VERSION, updates: [] };
      }
      throw new KbarsError('讀不到 kbars/manifest.json');
    }
    try {
      const m = JSON.parse(text) as KbarsManifest;
      if (m.format === KBARS_FORMAT && Array.isArray(m.updates) && (m.minute === undefined || Array.isArray(m.minute.files)) && (m.dividends === undefined || Array.isArray(m.dividends.files))) return m;
    } catch { /* 下面丟錯 */ }
    throw new KbarsError('kbars/manifest.json 壞了：先從同步的資料夾或私人 repo 拿回一份放回去（不會自己覆蓋）');
  };
  /** 管理指令用：manifest 壞了回給使用者看得懂的錯。 */
  const manifestForCommand = (): KbarsManifest => {
    try { return loadManifest(); } catch (error) { throw new AdminError(error instanceof KbarsError ? error.message : 'manifest 讀不到'); }
  };
  /** 被強制結束時留下的匯出暫存檔：開始匯出前清掉（同一時間只有一個背景工作）。 */
  const cleanStaleExports = () => {
    try { for (const entry of readdirSync(dir)) if (STALE_EXPORT.test(entry)) removeFile(join(dir, entry)); } catch { /* 還沒有資料夾 */ }
  };
  const saveManifest = (m: KbarsManifest) => {
    writeFileSync(`${manifestFile}.tmp`, JSON.stringify(m, null, 2));
    renameSync(`${manifestFile}.tmp`, manifestFile);
  };
  /** 上傳與同步的時候用的：檔名不變、內容會變的（1 分 K、除權息公告），認「檔名#sha256」。 */
  const changing = (m: KbarsManifest) => [...(m.minute?.files ?? []), ...(m.dividends?.files ?? [])];
  const keyOf = (f: { name: string; sha256: string }) => `${f.name}#${f.sha256}`;
  const latest = (m: KbarsManifest) => m.updates.at(-1) ?? m.full;
  const instruments = () => host.core.instrumentList().filter((i) => VENUES.has(i.venue));

  const loadRestore = async (): Promise<{ repo: string; imported: string[] } | undefined> => {
    const saved = await host.storage.getSetting(RESTORE_SETTING);
    return saved === undefined ? undefined : JSON.parse(saved) as { repo: string; imported: string[] };
  };
  /** 現在為什麼不能匯出、同步、上傳；可以的話是 undefined。 */
  const refusal = async (): Promise<string | undefined> => {
    if (await host.storage.getSetting(STANDBY_SETTING)) return '這台電腦是主機的備援，K 棒由主機匯出與上傳。以後改回用這台電腦的話，先跑 istock-admin kbars-standby off';
    if (await loadRestore()) return '從私人 repo 拿回來的還沒做完：再跑一次 istock-admin kbars-restore，會接著做';
    return undefined;
  };
  const allowed = async () => { const why = await refusal(); if (why) throw new AdminError(why); };

  const isOurError = (error: unknown) => error instanceof KbarsError || error instanceof PublishError || error instanceof MinuteExportError || error instanceof MirrorError || error instanceof DividendsError;
  const background = (what: string, fn: () => Promise<unknown>): string => {
    if (running) return 'busy';
    if (stopping) return 'stopping';
    running = true;
    job = { what, startedAt: now() };
    const j = job;
    current = fn().then((result) => { j.result = result; }, (error: unknown) => {
      j.error = isOurError(error) ? (error as Error).message : isFull(error) ? '空間滿了：清出空間再跑一次' : error instanceof Error ? error.name : 'unknown';
      host.log.warn('kbars.failed', { what, kind: error instanceof Error ? error.name : 'unknown' });
    }).finally(() => { running = false; });
    return 'started';
  };

  /** 匯出：full 是全部；否則從上次的檔之後。 */
  const exportPack = async (full: boolean): Promise<KbarsFile | 'nothingNew'> => {
    const manifest = loadManifest();
    const base = full ? undefined : latest(manifest);
    if (!full && !base) throw new KbarsError('還沒有完整檔：先跑 kbars-export full');
    if (await options.exchangeBusy?.()) throw new KbarsError('交易所的資料正在補：補完再匯出');
    cleanStaleExports();
    const cutoff: Record<string, string> = { ...(base?.throughByVenue ?? {}) };
    const byVenue: Record<string, string> = { ...cutoff };
    const after = base ? Object.values(cutoff).sort()[0] ?? base.through : undefined;
    const list = instruments();
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.export-${now()}.sqlite`);
    removeFile(tmp);
    const db = new DatabaseSync(tmp);
    let bars = 0;
    let actions = 0;
    let used = 0;
    let last = base?.through ?? '';
    try {
      db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
      db.exec(SCHEMA);
      const insInst = db.prepare('INSERT INTO instrument VALUES (?, ?, ?, ?, ?, ?)');
      const insBar = db.prepare('INSERT INTO bar_1d VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      const insAction = db.prepare('INSERT INTO corporate_action VALUES (?, ?, ?, ?, ?)');
      job!.total = list.length;
      for (const [n, inst] of list.entries()) {
        if (stopping) throw new KbarsError('伺服器要關了');
        job!.done = n;
        const from = cutoff[inst.venue];
        // 更新檔的事件要對官方日 K：多讀一年，停牌比較久的也對得到。
        const readFrom = base && from ? localToMicros(inst.venue, addDays(from, -EVENTS_OVERLAP_DAYS - 366)) : 0;
        const read = await host.storage.readBars({ instrument: inst.instrument, interval: '1d', from: readFrom, to: Number.MAX_SAFE_INTEGER });
        const picked = selectForPack(read.bars, await host.storage.loadCorporateActions(inst.instrument));
        const outBars = base && from ? picked.bars.filter((b) => b.tradingDay > from) : picked.bars;
        const outActions = base && from ? picked.actions.filter((a) => a.tradingDay >= addDays(from, -EVENTS_OVERLAP_DAYS)) : picked.actions;
        if (!outBars.length && !outActions.length) continue;
        db.exec('BEGIN');
        insInst.run(inst.instrument, inst.venue, inst.symbol, inst.name, inst.kind, inst.priceDecimals);
        for (const b of outBars) {
          insBar.run(inst.instrument, b.tradingDay, b.open, b.high, b.low, b.close, b.volume, b.turnover ?? null);
          if (b.tradingDay > last) last = b.tradingDay;
          if (b.tradingDay > (byVenue[inst.venue] ?? '')) byVenue[inst.venue] = b.tradingDay;
        }
        for (const a of outActions) insAction.run(inst.instrument, a.tradingDay, a.prevClose, a.referencePrice, a.kind ?? null);
        db.exec('COMMIT');
        used++;
        bars += outBars.length;
        actions += outActions.length;
        await yieldNow();
      }
      if (!full && !bars) { db.close(); removeFile(tmp); return 'nothingNew'; }
      const generatedAt = new Date(now() / 1000).toISOString();
      const meta: Record<string, string> = {
        format: KBARS_FORMAT, formatVersion: String(KBARS_FORMAT_VERSION), kind: full ? 'full' : 'update', through: last, generatedAt,
        instruments: String(used), bars: String(bars), actions: String(actions), ...(after ? { after } : {}),
        ...Object.fromEntries(Object.entries(byVenue).map(([v, d]) => [`through.${v}`, d])),
      };
      const insMeta = db.prepare('INSERT INTO meta VALUES (?, ?)');
      for (const [k, v] of Object.entries(meta)) insMeta.run(k, v);
      db.close();
    } catch (error) {
      try { db.close(); } catch { /* 已經關了 */ }
      removeFile(tmp);
      throw error;
    }
    const name = full ? `kbars-full-${last}.sqlite` : `kbars-update-${last}-${String(manifest.updates.length + 1).padStart(4, '0')}.sqlite`;
    renameSync(tmp, join(dir, name));
    const file: KbarsFile = {
      name, kind: full ? 'full' : 'update', ...(after ? { after } : {}), through: last, throughByVenue: byVenue, sha256: await sha256File(join(dir, name)), bytes: statSync(join(dir, name)).size,
      instruments: used, bars, actions, generatedAt: new Date(now() / 1000).toISOString(),
    };
    const next: KbarsManifest = full
      ? { format: KBARS_FORMAT, formatVersion: KBARS_FORMAT_VERSION, full: file, updates: [], ...(manifest.minute ? { minute: manifest.minute } : {}), ...(manifest.dividends ? { dividends: manifest.dividends } : {}) }
      : { ...manifest, updates: [...manifest.updates, file] };
    saveManifest(next);
    host.log.info('kbars.exported', { kind: file.kind, bars, actions, instruments: used, bytes: file.bytes });
    return file;
  };

  /**
   * 匯入一個完整檔或更新檔：日 K 與事件記成 kbars（和交易所一樣優先，但只補洞：已經有的交易所或 kbars 不蓋）。
   * 寫之前先看整個檔：日期是真的日子、價格是整數而且開高低收對得上、小數位數與市場和這邊的商品清單一樣、每一列都屬於檔裡的某一檔；
   * 有一處不對整個檔不收。這邊的清單沒有的商品略過，檔數與筆數回報出來。回報的 bars、actions 是真的寫進去的筆數。
   */
  const importPack = async (path: string, expected?: string): Promise<{ bars: number; actions: number; through: string; skippedInstruments: number; skippedBars: number; skippedActions: number; notices?: number }> => {
    if (expected && (await sha256File(path)) !== expected.toLowerCase()) throw new KbarsError('雜湊不對：檔案壞了或不是這個版本');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const meta = Object.fromEntries((db.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
      if (meta.format === MINUTE_FORMAT) {
        // 1 分 K 的檔（docs/tasks/minute-kbars.md 3.7）。
        if (Number(meta.formatVersion) > MINUTE_FORMAT_VERSION) throw new KbarsError('檔的格式比這版伺服器新：先更新伺服器');
        const known = new Map(host.core.instrumentList().map((i) => [i.instrument as string, i]));
        // 寫之前先記「要重出」：匯到一半停掉，寫進去的照樣會重出（manifest 才會有它，例如重裝之後從資料夾匯回來）。
        if (isMonth(meta.month)) await markMinuteDirty(host.storage, [meta.month]);
        const r = await importMinuteFile(db, { storage: host.storage, known, stopping: () => stopping, progress: (d, total) => { job!.done = d; job!.total = total; } });
        host.log.info('kbars.minute-imported', r);
        return { ...r, actions: 0, through: meta.through ?? '', skippedActions: 0 };
      }
      if (meta.format === NOTICE_FILE_FORMAT) {
        const r = await host.storage.importNotices(path);
        if (!r.ok) throw new KbarsError(r.reason === 'newer' ? '檔的格式比這版伺服器新：先更新伺服器' : '檔裡有格式不對的除權息公告：整個檔不收');
        host.log.info('kbars.dividends-imported', { notices: r.notices, added: r.added });
        return { bars: 0, actions: 0, through: r.through, skippedInstruments: 0, skippedBars: 0, skippedActions: 0, notices: r.added };
      }
      if (meta.format !== KBARS_FORMAT) throw new KbarsError('不是 K 棒資料模組的檔');
      if (Number(meta.formatVersion) > KBARS_FORMAT_VERSION) throw new KbarsError('檔的格式比這版伺服器新：先更新伺服器');
      const known = new Map(host.core.instrumentList().map((i) => [i.instrument as string, i]));
      const list = db.prepare('SELECT instrument, venue, price_decimals FROM instrument').all() as { instrument: string; venue: string; price_decimals: number }[];
      const mismatched = list.filter((r) => { const i = known.get(r.instrument); return i && (i.venue !== r.venue || i.priceDecimals !== Number(r.price_decimals)); }).length;
      if (mismatched) throw new KbarsError(`檔裡有 ${mismatched} 檔的市場或小數位數和這邊的商品清單不一樣：整個檔不收`);
      // 寫之前一檔一檔看完整個檔（中間讓出主執行緒，完整檔有幾百萬根）：有一處不對就整個檔不收。
      const int = (c: string) => `typeof(${c}) <> 'integer'`;
      const badBars = db.prepare(`SELECT count(*) AS n FROM bar_1d WHERE instrument = ? AND (
        ${int('open')} OR ${int('high')} OR ${int('low')} OR ${int('close')} OR ${int('volume')} OR (turnover IS NOT NULL AND (${int('turnover')} OR turnover < 0))
        OR low < 0 OR volume < 0 OR high < max(open, close) OR low > min(open, close))`);
      const badActions = db.prepare(`SELECT count(*) AS n FROM corporate_action WHERE instrument = ? AND (${int('prev_close')} OR ${int('reference_price')} OR prev_close <= 0 OR reference_price < 0)`);
      const daysOf = db.prepare('SELECT trading_day AS d FROM bar_1d WHERE instrument = ? UNION SELECT trading_day FROM corporate_action WHERE instrument = ?');
      const countBars = db.prepare('SELECT count(*) AS n FROM bar_1d WHERE instrument = ?');
      const countActions = db.prepare('SELECT count(*) AS n FROM corporate_action WHERE instrument = ?');
      const count = (q: typeof countBars, id: string) => (q.get(id) as { n: number }).n;
      let listedBars = 0;
      let listedActions = 0;
      let badRows = 0;
      job!.total = list.length * 2;
      for (const [n, row] of list.entries()) {
        if (stopping) throw new KbarsError('伺服器要關了');
        job!.done = n;
        badRows += count(badBars, row.instrument) + count(badActions, row.instrument);
        badRows += (daysOf.all(row.instrument, row.instrument) as { d: unknown }[]).filter((r) => typeof r.d !== 'string' || !isTradingDayText(r.d)).length;
        listedBars += count(countBars, row.instrument);
        listedActions += count(countActions, row.instrument);
        if (n % 10 === 9) await yieldNow();
      }
      // 不屬於清單裡任何一檔的列（一檔一檔看不到）：總數對不上就是有。
      const totals = db.prepare('SELECT (SELECT count(*) FROM bar_1d) AS b, (SELECT count(*) FROM corporate_action) AS a').get() as { b: number; a: number };
      badRows += totals.b - listedBars + totals.a - listedActions;
      if (badRows) throw new KbarsError(`檔裡有 ${badRows} 筆格式不對（日期、價格或商品）：整個檔不收`);
      let skippedInstruments = 0;
      let skippedBars = 0;
      let skippedActions = 0;
      const barsOf = db.prepare('SELECT trading_day, open, high, low, close, volume, turnover FROM bar_1d WHERE instrument = ? ORDER BY trading_day');
      const actionsOf = db.prepare('SELECT trading_day, prev_close, reference_price, kind FROM corporate_action WHERE instrument = ?');
      let bars = 0;
      let actions = 0;
      for (const [n, row] of list.entries()) {
        if (stopping) throw new KbarsError('伺服器要關了');
        job!.done = list.length + n;
        const inst = known.get(row.instrument);
        if (!inst) { skippedInstruments++; skippedBars += count(countBars, row.instrument); skippedActions += count(countActions, row.instrument); continue; }
        const outBars = (barsOf.all(row.instrument) as Record<string, number | string | null>[]).map((r): Bar => ({
          type: 'bar', v: 0, instrument: inst.instrument, source: KBARS_SOURCE, interval: '1d', tradingDay: String(r.trading_day),
          ts: localToMicros(inst.venue, String(r.trading_day), 13, 30), start: localToMicros(inst.venue, String(r.trading_day)),
          open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume), final: true,
          ...(r.turnover === null ? {} : { turnover: Number(r.turnover) }),
        }));
        const outActions = (actionsOf.all(row.instrument) as Record<string, number | string | null>[]).map((r): CorporateAction => ({
          type: 'corporateAction', v: 0, instrument: inst.instrument, source: KBARS_SOURCE, ts: now(), tradingDay: String(r.trading_day),
          prevClose: Number(r.prev_close), referencePrice: Number(r.reference_price), ...(r.kind ? { kind: r.kind as NonNullable<CorporateAction['kind']> } : {}),
        }));
        if (outBars.length) bars += (await host.storage.importDailyBars(outBars)).written;
        if (outActions.length) actions += (await host.storage.importCorporateActions(outActions)).saved;
        await yieldNow();
      }
      host.log.info('kbars.imported', { bars, actions, skippedInstruments, skippedBars, skippedActions });
      return { bars, actions, through: meta.through ?? '', skippedInstruments, skippedBars, skippedActions };
    } finally {
      db.close();
    }
  };

  /**
   * 上一次出的那個月的檔裡有、今天的商品清單沒有的（下市的）：照舊放進去，重出時不會默默少掉。
   * 檔是從私人 repo 拿回來的話，資料庫裡沒有它們的 K（匯入時略過），從舊檔照抄（carried）。
   */
  const delisted = (previous: MinuteFile, list: readonly Instrument[]): Instrument[] => {
    const have = new Set(list.map((i) => i.instrument as string));
    return readOld(previous, (db) => (db.prepare('SELECT instrument, venue, symbol, name, kind, price_decimals FROM instrument').all() as Record<string, string | number>[])
      .filter((r) => !have.has(String(r.instrument)) && VENUES.has(String(r.venue)))
      .map((r) => ({ type: 'instrument', v: 0, ts: 0, instrument: String(r.instrument), venue: String(r.venue), symbol: String(r.symbol), name: String(r.name), kind: String(r.kind), priceDecimals: Number(r.price_decimals) }) as unknown as Instrument));
  };
  const carried = (previous: MinuteFile, inst: Instrument): Bar[] => readOld(previous, (db) => fileMinuteBars(db, inst));
  /** 讀完就關：Windows 上開著的檔不能換掉。不見了、讀不懂丟 OldFileError。 */
  const readOld = <R>(previous: MinuteFile, read: (db: DatabaseSync) => R): R => {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(join(dir, previous.name), { readOnly: true });
      return read(db);
    } catch { throw new OldFileError(previous.month); } finally { try { db?.close(); } catch { /* 沒開成 */ } }
  };

  /** 交易所最後補完的時間（exchange.status 的 lastSuccessAt；沒有是 0）。 */
  const exchangeSyncedAt = async (): Promise<number> => {
    try { return Number((JSON.parse((await host.storage.getSetting('exchange.status')) ?? '{}') as { lastSuccessAt?: unknown }).lastSuccessAt) || 0; } catch { return 0; }
  };
  const loadPending = async (): Promise<{ at: number; months: string[] }> => {
    try {
      const v = JSON.parse((await host.storage.getSetting(MINUTE_PENDING)) ?? '{}') as { at?: unknown; months?: unknown };
      return { at: Number(v.at) || 0, months: Array.isArray(v.months) ? v.months.filter(isMonth) : [] };
    } catch { return { at: 0, months: [] }; }
  };
  /** 現在要重出的月份：要重出的清單裡，扣掉「等官方日 K、交易所之後還沒再補完」的。 */
  const minuteDue = async (): Promise<string[]> => {
    const dirty = await minuteDirty(host.storage);
    if (!dirty.length) return [];
    const pending = await loadPending();
    if (pending.at !== (await exchangeSyncedAt())) return dirty;
    const waiting = new Set(pending.months);
    return dirty.filter((m) => !waiting.has(m));
  };

  /**
   * 重出要重出的 1 分 K 月份（docs/tasks/minute-kbars.md 3.7）。內容沒變的不換檔；官方日 K 還沒公布的天（pending）留在清單裡，
   * 交易所下一次補完再出。force 是管理指令：清單裡的全部都出。
   */
  const exportMinute = async (force = false) => {
    if (await options.exchangeBusy?.()) throw new KbarsError('交易所的資料正在補：補完再匯出');
    const syncedAt = await exchangeSyncedAt();
    // 只留最近一年（3.9）：清單裡更早的月份拿掉、檔刪掉；同步的資料夾下一次同步時跟著刪（自己放的），私人 repo 上的留著。
    const keepMonth = minuteKeepFrom(localParts(now(), 'TWSE').day).slice(0, 7);
    const current = loadManifest();
    const old = (current.minute?.files ?? []).filter((f) => f.month < keepMonth);
    if (old.length) {
      saveManifest({ ...current, minute: { formatVersion: MINUTE_FORMAT_VERSION, files: current.minute!.files.filter((f) => f.month >= keepMonth) } });
      for (const f of old) removeFile(join(dir, f.name));
      host.log.info('kbars.minute-pruned', { months: old.length });
    }
    const listed = force ? await minuteDirty(host.storage) : await minuteDue();
    const tooOld = listed.filter((m) => m < keepMonth);
    if (tooOld.length) await clearMinuteDirty(host.storage, tooOld);
    const months = listed.filter((m) => m >= keepMonth);
    if (!months.length) return { months: 0, ...(old.length ? { pruned: old.length } : {}) };
    mkdirSync(dir, { recursive: true });
    cleanStaleExports();
    const waiting: string[] = [];
    const list = instruments();
    /** 有放在私人 repo：舊檔壞了拿得回來，先不重出。不然下市的那幾檔會從這裡和 repo 一起不見。 */
    const fetchable = (await host.storage.getSetting(REPO_SETTING)) !== undefined;
    const broken: string[] = [];
    const done: string[] = [];
    let exported = 0;
    let unchanged = 0;
    let pending = 0;
    for (const month of months) {
      const manifest = loadManifest();
      const files = manifest.minute?.files ?? [];
      const previous = files.find((f) => f.month === month);
      const write = (gone: readonly Instrument[]) => exportMinuteMonth({
        storage: host.storage, instruments: [...list, ...gone], carried: (inst) => (gone.includes(inst) ? carried(previous!, inst) : []), dir, month, now: now(), previous, stopping: () => stopping,
        progress: (d, total) => { job!.done = d; job!.total = total; },
      });
      let r: Awaited<ReturnType<typeof write>>;
      try { r = await write(previous ? delisted(previous, list) : []); } catch (error) {
        if (!(error instanceof OldFileError)) throw error;
        if (fetchable) { broken.push(month); waiting.push(month); continue; }
        r = await write([]);
      }
      pending += r.pending;
      if (r.pending) waiting.push(month); else done.push(month);
      if (r.unchanged) { unchanged++; continue; }
      const rest = files.filter((f) => f.month !== month);
      if (!r.file && previous) removeFile(join(dir, previous.name));
      const next = [...rest, ...(r.file ? [r.file] : [])].sort((a, b) => (a.month < b.month ? -1 : 1));
      saveManifest({ ...manifest, minute: { formatVersion: MINUTE_FORMAT_VERSION, files: next } });
      if (r.file) { exported++; host.log.info('kbars.minute-exported', { bars: r.file.bars, instruments: r.file.instruments, excludedDays: r.file.excludedDays, bytes: r.file.bytes }); }
    }
    await clearMinuteDirty(host.storage, done);
    // 這次沒出到的、之前在等的月份照樣等（交易所沒再補完的話）。
    const before = await loadPending();
    const still = before.at === syncedAt ? before.months.filter((m) => !months.includes(m)) : [];
    const nowWaiting = [...new Set([...still, ...waiting])].sort();
    await host.storage.setSetting(MINUTE_PENDING, nowWaiting.length ? JSON.stringify({ at: syncedAt, months: nowWaiting }) : undefined);
    if (broken.length) throw new KbarsError(`${broken.join('、')} 的 1 分 K 檔不見了或壞了，先不重出：跑 istock-admin kbars-restore 從私人 repo 拿回來`);
    return { months: months.length, exported, unchanged, pending, ...(old.length ? { pruned: old.length } : {}) };
  };

  const loadMirrorState = async (): Promise<{ dir?: string; files: Record<string, string>; last?: { at: number; copied?: number; removed?: number; error?: string } }> => {
    try { return { files: {}, ...(JSON.parse((await host.storage.getSetting(MIRROR_STATE)) ?? '{}') as object) }; } catch { return { files: {} }; }
  };

  /**
   * 同步到使用者的資料夾（有設的話）。失敗只記下來、不擋上傳，下一次再補。
   * 記下這次確認過的檔（同一個資料夾）：下一次省得重算雜湊，也只有這些之後不在 manifest 裡了才會被刪。
   */
  const syncMirror = async (saved?: { failed?: string; mirror?: string }): Promise<{ copied: number; removed: number } | { skipped: string } | { failed: string }> => {
    const dest = await host.storage.getSetting(MIRROR_SETTING);
    if (!dest) return { skipped: 'noMirror' };
    const state = await loadMirrorState();
    // 用真正的位置比（同一個路徑的連結改指到別的資料夾時，不照舊的清單刪新資料夾的檔）。
    const checked = checkMirrorDir(dest);
    const real = checked.ok ? checked.dir : dest;
    const known = state.dir === real ? state.files : {};
    try {
      // 除權息公告沒出成（可能沒合到資料夾裡那一份）：這次不碰那個檔。
      const { dividends, ...rest } = loadManifest();
      const m: KbarsManifest = dividends && !saved?.failed && !saved?.mirror ? { ...rest, dividends } : rest;
      const files = [...(m.full ? [m.full] : []), ...m.updates, ...changing(m)];
      // manifest 沒有 1 分 K（或除權息公告）那一段時，資料夾裡的那些檔一個都不刪。
      const keep = keepUnlisted({ minute: !!m.minute?.files.length, dividends: !!m.dividends?.files.length });
      const r = await mirrorFiles({ src: dir, dest, files, manifestJson: JSON.stringify(m, null, 2), known, stopping: () => stopping, keep });
      if (r.failed.length) {
        // 這次沒刪舊檔：舊的照樣記著，之後成功時才刪得到。
        const why = `${r.failed.length} 個檔沒有同步成功，manifest 與舊檔先不動：${r.failed[0]}`;
        await host.storage.setSetting(MIRROR_STATE, JSON.stringify({ dir: real, files: { ...known, ...r.known }, last: { at: now(), copied: r.copied, error: why } }));
        host.log.warn('kbars.mirror-failed', { kind: 'partial', failed: r.failed.length, copied: r.copied });
        return { failed: why };
      }
      await host.storage.setSetting(MIRROR_STATE, JSON.stringify({ dir: real, files: r.known, last: { at: now(), copied: r.copied, removed: r.removed, ...(saved?.mirror ? { error: saved.mirror } : {}) } }));
      host.log.info('kbars.mirrored', { copied: r.copied, removed: r.removed });
      return { copied: r.copied, removed: r.removed };
    } catch (error) {
      const why = error instanceof MirrorError ? error.message : error instanceof Error ? error.name : 'unknown';
      await host.storage.setSetting(MIRROR_STATE, JSON.stringify({ ...state, last: { at: now(), error: why } }));
      host.log.warn('kbars.mirror-failed', { kind: error instanceof Error ? error.name : 'unknown' });
      return { failed: why };
    }
  };

  /** 還沒上傳的檔與最新的 manifest 放上私人 repo；沒設 repo 或金鑰就不做。 */
  const publishPending = async (): Promise<{ uploaded: number; skipped?: string; failed?: string }> => {
    const repo = await host.storage.getSetting(REPO_SETTING);
    const token = host.vault().get(TOKEN_NAME);
    if (!repo) return { uploaded: 0, skipped: 'noRepo' };
    if (!token) return { uploaded: 0, skipped: 'noToken' };
    const m = loadManifest();
    const daily = [...(m.full ? [m.full] : []), ...m.updates];
    const minute = m.minute?.files ?? [];
    if (!daily.length && !minute.length) return { uploaded: 0, skipped: 'nothingExported' };
    const done = new Set<string>(JSON.parse((await host.storage.getSetting(PUBLISHED_SETTING)) ?? '[]') as string[]);
    const pub = createPublisher({ token, repo, ...(options.publishFetch ? { fetch: options.publishFetch } : {}) });
    const json = JSON.stringify(m, null, 2);
    const sha = sha256Of(json);
    const there = await pub.manifest();
    // 還沒傳的除權息公告和清單對不上（壞了、不見了，又沒辦法重出）：這次不傳它，清單上留 repo 原本的那一段。
    const broken: string[] = [];
    for (const f of m.dividends?.files ?? []) if (!done.has(keyOf(f)) && !(await intact(dir, f).catch(() => false))) broken.push(f.name);
    if (there !== undefined && ![sha, await host.storage.getSetting(PUBLISHED_MANIFEST), await host.storage.getSetting(PUBLISHING_MANIFEST)].includes(sha256Of(there)))
      throw new KbarsError('repo 上的 K 棒不是這一台上次放的（是別台放的，或中間換過 repo），不蓋掉：先跑 istock-admin kbars-restore 拿回來接著做，或換一個 repo');
    // 日 K 的檔出了就不變，記檔名；1 分 K 與除權息公告的檔名不變、內容會變，記「檔名#sha256」。
    const items = [
      ...daily.map((f) => ({ key: f.name, f, note: `${f.kind === 'full' ? '完整檔' : '更新檔'}｜到 ${f.through}｜${f.bars} 根日 K、${f.actions} 筆事件｜sha256 ${f.sha256}` })),
      ...minute.map((f) => ({ key: keyOf(f), f, note: `1 分 K｜${f.month}｜到 ${f.through}｜${f.bars} 根、${f.instruments} 檔｜sha256 ${f.sha256}` })),
    ];
    let uploaded = 0;
    const send = async ({ key, f, note, again }: { key: string; f: { name: string; sha256: string }; note: string; again?: boolean }) => {
      if (done.has(key)) return;
      if (stopping) throw new KbarsError('伺服器要關了');
      if (!existsSync(join(dir, f.name))) throw new KbarsError(`找不到要上傳的檔 ${f.name}`);
      if ((await pub.publishFile(join(dir, f.name), f.name, note, f.sha256, again)) === 'uploaded') uploaded++;
      for (const old of [...done]) if (old.startsWith(`${f.name}#`)) done.delete(old);
      done.add(key);
      await host.storage.setSetting(PUBLISHED_SETTING, JSON.stringify([...done]));
    };
    for (const item of items) await send(item);
    // 除權息公告最後才傳，緊接著清單：傳到一半停掉時，清單和它對不上的時間最短。傳不上去也不擋 K 棒的清單。
    const listedThere = there === undefined ? undefined : (JSON.parse(there) as KbarsManifest).dividends;
    // repo 上有公告的檔、這一台卻從來沒拿過也沒傳過（用不認得公告的舊版接回來的）：手上的不一定齊，不能蓋掉。
    // 看有沒有檔，不看清單：舊版重出完整檔時，會把清單上的這一段丟掉。
    let unseen = false;
    for (const f of (m.dividends?.files ?? []).filter((x) => !broken.includes(x.name))) {
      try {
        if (![...done].some((key) => key.startsWith(`${DIVIDENDS_FILE}#`))) {
          if (await pub.has(f.name)) { unseen = true; broken.push(f.name); continue; }
          // 先記下來：傳完、還沒記好就停掉的，下一次才認得那是自己放的。
          done.add(DIVIDENDS_LOST);
          await host.storage.setSetting(PUBLISHED_SETTING, JSON.stringify([...done]));
        }
        await send({ key: keyOf(f), f, note: `除權息公告｜到 ${f.through}｜${f.notices} 則、收過 ${f.days} 天｜sha256 ${f.sha256}`, again: true });
      } catch (error) {
        if (stopping) throw error;
        host.log.warn('kbars.dividends-upload-failed', { kind: error instanceof Error ? error.name : 'unknown' });
        broken.push(f.name);
      }
    }
    let [text, textSha] = [json, sha];
    if (broken.length) {
      const { dividends: _, ...rest } = m;
      text = JSON.stringify({ ...rest, ...(listedThere ? { dividends: listedThere } : {}) }, null, 2);
      textSha = sha256Of(text);
    }
    if (uploaded || (await host.storage.getSetting(PUBLISHED_MANIFEST)) !== textSha) {
      await host.storage.setSetting(PUBLISHING_MANIFEST, textSha);
      await pub.publishManifest(text);
      await host.storage.setSetting(PUBLISHED_MANIFEST, textSha);
    }
    host.log.info('kbars.published', { uploaded });
    if (unseen) return { uploaded, failed: '這一台還沒拿回 repo 上的除權息公告，先不蓋掉：跑 istock-admin kbars-restore；K 棒傳好了' };
    return { uploaded, ...(broken.length ? { failed: '除權息公告沒有傳上去（檔不見了、壞了或傳到一半斷線），之後會再試；K 棒傳好了' } : {}) };
  };
  /** 除權息公告沒出成：💡 這個時刻之前不再自己試（每 10 分鐘試一次沒有用）。 */
  let dividendsRetry = 0;
  const repoHasDividends = async () => (await host.storage.getSetting(REPO_SETTING)) !== undefined && (JSON.parse((await host.storage.getSetting(PUBLISHED_SETTING)) ?? '[]') as string[]).some((key) => key.startsWith(`${DIVIDENDS_FILE}#`) && key !== DIVIDENDS_LOST);
  /** 同步的資料夾（能用的話）。 */
  const mirrorPlace = async () => {
    const dest = await host.storage.getSetting(MIRROR_SETTING);
    const checked = dest === undefined ? undefined : checkMirrorDir(dest);
    return checked?.ok ? checked.dir : undefined;
  };
  /** 有完整檔之後才出。出錯只影響自己：回報出來，K 棒照樣同步與上傳。 */
  const saveDividends = async (): Promise<{ notices?: number; restored?: number; mirror?: string; failed?: string } | undefined> => {
    try {
      const manifest = loadManifest();
      if (!manifest.full) return undefined;
      const r = await exportDividends({ storage: host.storage, dir, section: manifest.dividends, fetchable: await repoHasDividends(), mirror: await mirrorPlace(), stamp: now() });
      dividendsRetry = 0;
      if (!r) return undefined;
      if (r.section) saveManifest({ ...manifest, dividends: r.section });
      const notices = r.section?.files[0]?.notices;
      host.log.info('kbars.dividends-exported', { ...(notices === undefined ? {} : { notices }), restored: r.restored });
      return { ...(notices === undefined ? {} : { notices }), restored: r.restored, ...(r.mirror ? { mirror: r.mirror } : {}) };
    } catch (error) {
      dividendsRetry = now() + 3_600_000_000;
      host.log.warn('kbars.dividends-failed', { kind: error instanceof Error ? error.name : 'unknown' });
      const code = (error as { code?: unknown }).code;
      return { failed: isOurError(error) ? (error as Error).message : isFull(error) ? '空間滿了：清出空間再跑一次' : typeof code === 'string' ? `存不進去（${code}）` : error instanceof Error ? error.name : 'unknown' };
    }
  };
  /** 除權息公告先出，再同步到使用者的資料夾，再上傳（docs/tasks/minute-kbars.md 3.8）。 */
  const mirrorAndPublish = async () => {
    const dividends = await saveDividends();
    const mirror = await syncMirror(dividends);
    const published = await publishPending().catch((error: unknown) => ({ uploaded: 0, failed: isOurError(error) ? (error as Error).message : error instanceof Error ? error.name : 'unknown' }));
    return { ...(dividends ? { dividends } : {}), mirror, published };
  };
  const exportAndPublish = async (full: boolean) => {
    const file = await exportPack(full);
    if (full) {
      // 新的完整檔：日 K 從頭傳；1 分 K 上傳過的照舊算數。
      const kept = (JSON.parse((await host.storage.getSetting(PUBLISHED_SETTING)) ?? '[]') as string[]).filter((k) => k.includes('#'));
      await host.storage.setSetting(PUBLISHED_SETTING, kept.length ? JSON.stringify(kept) : undefined);
    }
    return { file, ...(await mirrorAndPublish()) };
  };

  type Taken = { path?: string; sha256?: string; notices?: number; failed?: string };
  /**
   * repo 上的除權息公告合進資料庫。不照清單的雜湊核對：內容每天變，可能剛好傳到一半，檔自己驗得過就收；清單沒有這一段（舊版的程式出的）也找找看。
   * 沒有、壞了只回報，K 棒照拿；斷線就丟錯，再跑一次。
   */
  const takeDividends = async (pub: ReturnType<typeof createPublisher>, box: string, listed: boolean): Promise<Taken | undefined> => {
    let got: Awaited<ReturnType<typeof fetchLatest>>;
    job!.file = DIVIDENDS_FILE;
    try { got = await fetchLatest({ name: DIVIDENDS_FILE, max: DIVIDENDS_MAX, folder: box, open: pub.open, stopping: () => stopping }); } catch (error) {
      if (!(error instanceof MissingFileError)) throw error;
      return listed ? { failed: 'repo 上找不到除權息公告的檔：沒有拿到，K 棒照拿' } : undefined;
    }
    const r = await host.storage.importNotices(got.path);
    if (r.ok) return { ...got, notices: r.added };
    if (r.reason === 'newer') throw new KbarsError(NEWER);
    // 留著：萬一只是這一次讀不到，之後還能用 kbars-import 收進來。
    const kept = `kbars-dividends-damaged-${now()}.sqlite`;
    renameSync(got.path, join(dir, kept));
    return { failed: `repo 上的除權息公告讀不懂：沒有拿到，留在 kbars/${kept}；K 棒照拿` };
  };
  /** 換上拿回來的那一份；這一台有多的就換成合在一起的，不留空窗。回要存的清單。 */
  const placeDividends = async (m: KbarsManifest, taken: Taken | undefined): Promise<KbarsManifest> => {
    const path = join(dir, DIVIDENDS_FILE);
    // 這一台自己出過的先合進資料庫（讀不懂的就是要換掉它）。
    if (existsSync(path)) await host.storage.importNotices(path);
    // 沒拿到的，清單上那一段不算數。
    const section = taken?.path ? m.dividends : undefined;
    const old = section?.files[0];
    if (taken?.path && taken.sha256 === old?.sha256) renameSync(taken.path, path);
    const r = await exportDividends({ storage: host.storage, dir, section, fetchable: false, stamp: now() });
    const { dividends: _, ...rest } = m;
    return r?.section ? { ...rest, dividends: r.section } : old && existsSync(path) ? m : rest;
  };

  /**
   * 從私人 repo 把檔全部拿回來：一個一個抓、核對、寫進資料庫（只補洞），都做完才放進 kbars/、換上 repo 上的 manifest，從那裡接著出。
   * 停在哪裡都可以再跑一次接著做；做完之前不匯出、不上傳。
   */
  const restore = async (repo: string, token: string) => {
    const pub = createPublisher({ token, repo, ...(options.publishFetch ? { fetch: options.publishFetch } : {}) });
    const text = await pub.manifest();
    if (text === undefined) throw new KbarsError('repo 上還沒有 K 棒的清單：沒有東西可以拿回來');
    const listed = listedFiles(text);
    if (!listed?.files.length) throw new KbarsError('repo 上的清單看不懂，沒有拿');
    const m = JSON.parse(text) as KbarsManifest;
    if (m.formatVersion > KBARS_FORMAT_VERSION || (m.minute?.formatVersion ?? 0) > MINUTE_FORMAT_VERSION || isNewer(m.dividends)) throw new KbarsError('清單的格式比這版伺服器新：先更新伺服器');
    // 之後從清單寫的日子接著出：寫到未來的話，會永遠以為沒有新的。
    const today = localParts(now(), 'TWSE').day;
    const days = [...(m.full ? [m.full] : []), ...m.updates].flatMap((f) => [f.through, ...Object.values(f.throughByVenue ?? {})]);
    if (!days.every((day) => typeof day === 'string' && isTradingDayText(day) && day <= today) || !(m.minute?.files ?? []).every((f) => isMonth(f.month) && f.name === minuteFileName(f.month)) || !rightSection(m.dividends))
      throw new KbarsError('repo 上的清單裡有不對的日期，沒有拿');
    // 還沒登入行情時商品清單是空的，檔裡的會全部被略過。
    const venues = new Set(instruments().map((i) => i.venue as string));
    if (![...VENUES].every((venue) => venues.has(venue))) throw new KbarsError('股票清單還沒拿到：等行情登入好了再跑');
    // 寫過的照內容認，換一個 repo 拿也不用再寫一次。
    const state = { repo, imported: (await loadRestore())?.imported ?? [] };
    const save = () => host.storage.setSetting(RESTORE_SETTING, JSON.stringify(state));
    await save();
    const box = join(dir, 'restore');
    const months = new Map((m.minute?.files ?? []).map((f) => [f.name, f.month]));
    const places: string[] = [];
    const kbarFiles = listed.files.filter((f) => f.name !== DIVIDENDS_FILE);
    const total: { files: number; imported: number; bars: number; actions: number; skippedInstruments: number; notices?: number; dividends?: string } = { files: listed.files.length, imported: 0, bars: 0, actions: 0, skippedInstruments: 0 };
    for (const [n, file] of kbarFiles.entries()) {
      job!.file = `${n + 1}/${kbarFiles.length} ${file.name}`;
      const path = await fetchFile({ file, folder: box, already: dir, open: pub.open, stopping: () => stopping });
      places.push(path);
      if (state.imported.includes(file.sha256)) continue;
      const month = months.get(file.name);
      const dirty = month !== undefined && (await minuteDirty(host.storage)).includes(month);
      const r = await importPack(path, file.sha256);
      // 剛寫進去的和檔一樣，不用重出。
      if (month !== undefined && !dirty) await clearMinuteDirty(host.storage, [month]);
      total.imported++;
      total.bars += r.bars;
      total.actions += r.actions;
      total.skippedInstruments = Math.max(total.skippedInstruments, r.skippedInstruments);
      state.imported.push(file.sha256);
      await save();
    }
    // K 棒都寫進去了才拿公告：公告一直抓不到時，K 棒不用等它。
    const dividends = await takeDividends(pub, box, m.dividends !== undefined);
    if (dividends?.failed) total.dividends = dividends.failed;
    if (dividends?.notices !== undefined) total.notices = dividends.notices;
    // 這一台出過、repo 上沒有或內容不一樣的月份（例如這裡多幾天、還沒傳上去）：接上之後重出。
    let own: MinuteFile[] = [];
    try { own = loadManifest().minute?.files ?? []; } catch { /* 不見了或壞了：就是要換掉它 */ }
    const same = new Set((m.minute?.files ?? []).map((f) => `${f.month}#${f.contentSha256}`));
    const extra = own.filter((f) => !same.has(`${f.month}#${f.contentSha256}`)).map((f) => f.month);
    if (extra.length) await markMinuteDirty(host.storage, extra);
    const names = new Set([DIVIDENDS_FILE, ...kbarFiles.map((f) => f.name)]);
    for (const [n, file] of kbarFiles.entries()) if (places[n] !== join(dir, file.name)) renameSync(places[n]!, join(dir, file.name));
    saveManifest(await placeDividends(m, dividends));
    for (const entry of readdirSync(dir)) if (/^kbars-(?!dividends-damaged-).+\.sqlite$/.test(entry) && !names.has(entry)) removeFile(join(dir, entry));
    try { for (const entry of readdirSync(box)) removeFile(join(box, entry)); rmdirSync(box); } catch { /* 沒有這個資料夾 */ }
    await host.storage.setSetting(REPO_SETTING, repo);
    await host.storage.setSetting(PUBLISHED_SETTING, JSON.stringify([...(m.full ? [m.full] : []), ...m.updates].map((f) => f.name).concat(changing(m).filter((f) => f.name !== DIVIDENDS_FILE || !dividends?.failed).map(keyOf), dividends?.failed ? [DIVIDENDS_LOST] : dividends?.sha256 && !m.dividends ? [`${DIVIDENDS_FILE}#${dividends.sha256}`] : [])));
    await host.storage.setSetting(PUBLISHED_MANIFEST, sha256Of(text));
    await host.storage.setSetting(RESTORED_SETTING, JSON.stringify({ at: now(), files: total.files }));
    await host.storage.setSetting(RESTORE_SETTING, undefined);
    dividendsRetry = 0;
    host.log.info('kbars.restored', { files: total.files, bars: total.bars, actions: total.actions, skippedInstruments: total.skippedInstruments });
    return total;
  };

  /** 重試的間隔：💡 1 小時起，連續沒成功就加倍，最長 8 小時；成功（不用再試）就歸零。 */
  let lastRetry = 0;
  let retryGap = 3_600_000_000;
  /** 同步失敗過，或 manifest 裡有還沒上傳的檔、上傳的 manifest 不是現在這一份（有設 repo 與金鑰時）。 */
  const retryDue = async (): Promise<boolean> => {
    if ((await host.storage.getSetting(MIRROR_SETTING)) && (await loadMirrorState()).last?.error) return true;
    if (!(await host.storage.getSetting(REPO_SETTING)) || !host.vault().get(TOKEN_NAME)) return false;
    const m = loadManifest();
    const done = new Set<string>(JSON.parse((await host.storage.getSetting(PUBLISHED_SETTING)) ?? '[]') as string[]);
    if (!m.full && !m.updates.length && !m.minute?.files.length) return false;
    const sha = sha256Of(JSON.stringify(m, null, 2));
    return [...(m.full ? [m.full] : []), ...m.updates].some((f) => !done.has(f.name)) || changing(m).some((f) => !done.has(keyOf(f)))
      || (await host.storage.getSetting(PUBLISHED_MANIFEST)) !== sha;
  };
  /** 收盤後到隔天早上（14:30～07:30，台北）：重試搬大檔、佔上傳頻寬，不在盤中做。 */
  const afterHours = () => { const m = Math.floor(localParts(now(), 'TWSE').microsOfDay / 60_000_000); return m >= 14 * 60 + 30 || m < 7 * 60 + 30; };

  /** 交易所的資料每成功補完一次（有完整檔之後），就試著出一個更新檔；沒有新的日 K 就不出。1 分 K 有要重出的月份也出。 */
  const tick = async () => {
    if (running || stopping) return;
    let status: { lastResult?: string; lastSuccessAt?: number } = {};
    let checked = 0;
    try {
      if (await refusal() || !loadManifest().full) return;
      status = JSON.parse((await host.storage.getSetting('exchange.status')) ?? '{}') as typeof status;
      checked = Number((await host.storage.getSetting(CHECKED_SETTING)) ?? 0);
    } catch { return; }
    const dailyDue = status.lastResult === 'ok' && !!status.lastSuccessAt && status.lastSuccessAt > checked;
    // 1 分 K：收集寫過的月份，收集沒在跑、交易所也沒在補的時候出。
    const minuteNow = !options.minuteBusy?.() && (await minuteDue().catch(() => [])).length > 0 && !(await options.exchangeBusy?.());
    // 除權息公告：早上收的，等收盤後再出（整份重寫、上傳）；資料庫比檔少的馬上補回來。
    const dividends = now() < dividendsRetry ? undefined : await dividendsState(host.storage, loadManifest().dividends).catch(() => undefined);
    const dividendsNow = dividends !== undefined && afterHours();
    if (!dailyDue && !minuteNow && !dividendsNow && dividends === 'behind') {
      // 盤中只補資料庫，不同步、不上傳。
      if (running || stopping) return;
      background('dividends', async () => ({ dividends: await saveDividends() }));
      return;
    }
    if (!dailyDue && !minuteNow && !dividendsNow) {
      // 上次同步或上傳沒成功：💡 每小時再試一次（不等下一次出檔）。
      if (!afterHours() || now() - lastRetry < retryGap) return;
      if (!(await retryDue().catch(() => false))) { retryGap = 3_600_000_000; return; }
      if (running || stopping || options.minuteBusy?.()) return;
      if (lastRetry) retryGap = Math.min(retryGap * 2, 8 * 3_600_000_000);
      lastRetry = now();
      background('publish', mirrorAndPublish);
      return;
    }
    if (running || stopping) return;
    const sync = status.lastSuccessAt;
    background('update', async () => {
      let file: unknown;
      if (dailyDue) {
        file = await exportPack(false);
        await host.storage.setSetting(CHECKED_SETTING, String(sync));
      }
      // 1 分 K 出錯不擋日 K 的更新檔同步與上傳。
      const minute = (dailyDue || minuteNow) && !options.minuteBusy?.()
        ? await exportMinute().catch((error: unknown) => ({ failed: isOurError(error) ? (error as Error).message : error instanceof Error ? error.name : 'unknown' }))
        : undefined;
      return { file, minute, ...(await mirrorAndPublish()) };
    });
  };
  if (options.autoStart !== false) {
    timer = (options.setTimer ?? ((fn, ms) => setInterval(fn, ms)))(() => tick().catch(() => undefined), options.checkEveryMs ?? 10 * 60_000);
  }

  /** 有幾則、收到哪一天；exported、uploaded：現在有的都在檔裡、都放上私人 repo 了。 */
  const dividendsStatus = async () => {
    const { notices, days, through } = await host.storage.noticeDigest();
    try {
      const section = loadManifest().dividends;
      const exported = !(await dividendsState(host.storage, section));
      const done = JSON.parse((await host.storage.getSetting(PUBLISHED_SETTING)) ?? '[]') as string[];
      // 檔傳了、清單還沒換上的不算：拿的那一台看清單。
      const listed = !section || (await host.storage.getSetting(PUBLISHED_MANIFEST)) === sha256Of(JSON.stringify(loadManifest(), null, 2));
      return { notices, days, through, exported, uploaded: exported && listed && (section?.files ?? []).every((f) => done.includes(keyOf(f))) };
    } catch { return { notices, days, through, exported: false, uploaded: false }; }
  };

  const commands: Record<string, AdminCommand> = {
    'kbars-export': async (args) => {
      await allowed();
      return { result: background(args.full === true ? 'full' : 'update', () => exportAndPublish(args.full === true)) };
    },
    'kbars-standby': async (args) => {
      if (args.on === true) await host.storage.setSetting(STANDBY_SETTING, 'on');
      if (args.on === false) await host.storage.setSetting(STANDBY_SETTING, undefined);
      return { standby: (await host.storage.getSetting(STANDBY_SETTING)) !== undefined };
    },
    'kbars-restore': async (args) => {
      const repo = args.repo ?? (await loadRestore())?.repo ?? (await host.storage.getSetting(REPO_SETTING));
      if (!isRepoName(repo)) throw new AdminError('要寫從哪個 repo 拿：帳號/名稱');
      if (await host.storage.getSetting(STANDBY_SETTING)) await allowed();
      const token = host.vault().get(TOKEN_NAME);
      if (!token) throw new AdminError(`保管處沒有 ${TOKEN_NAME}：先跑 istock-admin set-secret ${TOKEN_NAME}`);
      if (options.minuteBusy?.()) throw new AdminError('1 分 K 正在收集：收完再拿');
      return { result: background('restore', () => restore(repo, token)) };
    },
    'kbars-publish': async (args) => {
      if (args.repo !== undefined && !isRepoName(args.repo)) throw new AdminError('repo 的寫法是 帳號/名稱');
      if (await host.storage.getSetting(STANDBY_SETTING)) await allowed();
      // 換一個 repo：不等拿回來了。
      if (args.repo !== undefined && !running && (await loadRestore()) && (await loadRestore())!.repo !== args.repo) await host.storage.setSetting(RESTORE_SETTING, undefined);
      await allowed();
      if (args.repo !== undefined) {
        // 換了 repo：上傳過的清單作廢，新的 repo 從頭傳。
        if ((await host.storage.getSetting(REPO_SETTING)) !== args.repo) {
          await host.storage.setSetting(PUBLISHED_SETTING, undefined);
          await host.storage.setSetting(PUBLISHED_MANIFEST, undefined);
          await host.storage.setSetting(PUBLISHING_MANIFEST, undefined);
        }
        await host.storage.setSetting(REPO_SETTING, args.repo);
      }
      if (!host.vault().get(TOKEN_NAME)) throw new AdminError(`保管處沒有 ${TOKEN_NAME}：先跑 istock-admin set-secret ${TOKEN_NAME}`);
      // 上傳之前先同步到使用者的資料夾（3.8）。
      return { result: background('publish', mirrorAndPublish) };
    },
    'kbars-import': async (args) => {
      const path = typeof args.path === 'string' ? args.path : '';
      if (!path || !existsSync(path)) throw new AdminError('找不到這個檔（服務的帳號要讀得到）');
      const sha = typeof args.sha256 === 'string' ? args.sha256 : undefined;
      return { result: background('import', () => importPack(path, sha)) };
    },
    'kbars-minute-export': async (args) => {
      if (args.month !== undefined && !isMonth(args.month)) throw new AdminError('月份的寫法是 YYYY-MM');
      await allowed();
      if (options.minuteBusy?.()) throw new AdminError('1 分 K 正在收集：收完再出');
      if (!manifestForCommand().full) throw new AdminError('還沒有完整檔：先跑 kbars-export full');
      if (isMonth(args.month)) await markMinuteDirty(host.storage, [args.month]);
      return { result: background('minute', async () => ({
        minute: await exportMinute(true).catch((error: unknown) => ({ failed: isOurError(error) ? (error as Error).message : error instanceof Error ? error.name : 'unknown' })),
        ...(await mirrorAndPublish()),
      })) };
    },
    'kbars-mirror': async (args) => {
      if (args.dir === 'off') {
        await host.storage.setSetting(MIRROR_SETTING, undefined);
        return { result: 'off' };
      }
      if (typeof args.dir !== 'string' || !args.dir) throw new AdminError('要給資料夾的完整路徑，或 off');
      await allowed();
      const checked = checkMirrorDir(args.dir);
      if (!checked.ok) throw new AdminError(checked.reason);
      await host.storage.setSetting(MIRROR_SETTING, args.dir);
      // 設好就同步一次（有檔的話）。
      const started = manifestForCommand().full ? background('mirror', async () => syncMirror(await saveDividends())) : 'nothingExported';
      return { result: 'ok', sync: started };
    },
    'kbars-status': async () => {
      // 先記下有沒有在跑，再讀結果：讀的途中剛好跑完的話，這次還說在跑，不會說跑完了卻給舊的結果。
      const [wasRunning, lastJob] = [running, job];
      const mirror = await loadMirrorState();
      const restored = await host.storage.getSetting(RESTORED_SETTING);
      const dest = await host.storage.getSetting(MIRROR_SETTING);
      return {
        running: wasRunning, job: lastJob ?? null, standby: (await host.storage.getSetting(STANDBY_SETTING)) !== undefined, restore: (await loadRestore()) ? { state: 'unfinished' } : restored ? { state: 'done', ...JSON.parse(restored) as object } : { state: 'never' },
        publish: { repo: (await host.storage.getSetting(REPO_SETTING)) ?? null, token: host.vault().get(TOKEN_NAME) !== undefined, files: (JSON.parse((await host.storage.getSetting(PUBLISHED_SETTING)) ?? '[]') as string[]).length },
        mirror: { set: !!dest, files: dest ? Object.keys(mirror.files).length : 0, last: mirror.last ?? null },
        minuteDirty: await minuteDirty(host.storage),
        manifest: (() => { try { const m = loadManifest(); return existsSync(manifestFile) ? m : null; } catch (error) { return { error: (error as Error).message }; } })(),
        minutePending: await loadPending(),
        dividends: await dividendsStatus(),
      };
    },
  };
  return { commands, busy: () => running };
}
