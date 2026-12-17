// 使用者畫的線（userdata.sqlite 第 7 版的 drawing 表，docs/tasks/drawing.md 第 2 段、docs/plans/drawing.md 第 7 節）。
// 只在寫入的背景執行緒裡用（writer-worker.ts）；測試直接呼叫這裡的函式。表格與升級在 userdata-db.ts。
// - 正本在伺服器。每個指令帶 op_id：收過的不再做一次（記在 watchlist_op，加上「drawing:」前綴）；做指令與記 op_id 在同一個交易裡。
//   做過的指令只記結果的編號，不記線的內容（線的文字是個人的資料）；重送的照那條線現在的樣子回（current）。
// - 每條線有自己的版本（revision）：改一次加 1，刪除、救回也算；不比版本，後到的算數（同一條兩台同時改，留下後到的；改不同條的互不影響）。
// - 線的格式用 @istock/model/drawing 的 checkDrawing 檢查；不認得的欄位原樣存著（之後的版本加的欄位，舊伺服器存回去也不會刪掉）。
//   存著的線本身不再檢查：讀不懂的（例如之後的版本寫的）照樣留著、照樣給裝置，拒收不等於刪除（backlog 技術債，畫線第 1 段留給第 2 段的）。
// - 上限 💡：每檔 500 條、全部 5,000 條（沒刪的）；刪除區最多 10,000 條（一個人 30 天刪不到這麼多；超過時先清掉最早刪的，
//   擋住一直建了又刪塞滿檔案的裝置）。被拒絕的指令什麼都不改。
// - 刪除保留 30 天：期間「最近刪除的線」查得到、救得回；超過的在每日整理（purge）時清掉，清之前也已經查不到、救不回。
// - 線的文字、在哪幾檔畫了線都不寫進 log：這裡不寫 log，丟出的錯誤也不帶線的內容。
import type { DatabaseSync } from 'node:sqlite';
import { checkDrawing } from '@istock/model/drawing';
import type { Drawing } from '@istock/model/drawing';
import type { DeletedDrawingsResponse, DrawingChange, DrawingCommand, DrawingCommandReject, DrawingResult, DrawingsResponse, Micros } from '@istock/model';
import { inTransaction } from './format.ts';

export const DRAWING_STORE_LIMITS = { perInstrument: 500, total: 5000, deleted: 10_000 } as const;
/** 刪掉的線保留 30 天（系統時鐘）。 */
export const DRAWING_KEEP_DELETED_MICROS = 30 * 24 * 3600 * 1_000_000;

export interface DrawingEnvelope {
  opId: string;
  deviceId: string;
  command: DrawingCommand;
}

export interface DrawingApplied {
  result: DrawingResult;
  /** 這個 op_id 之前做過：成功過的回那條線現在的樣子、被拒絕過的照原本的拒絕回；什麼都沒改，不用再推給裝置。 */
  repeated: boolean;
  /** 要推給裝置的變動（被拒絕、重送的沒有）。 */
  change?: DrawingChange | undefined;
}

export interface DrawingStore {
  /** 全部沒刪的線（GET /api/drawings）。 */
  list(): DrawingsResponse;
  /** 最近 30 天刪掉的線（新刪的在前）。 */
  deleted(now: Micros): DeletedDrawingsResponse;
  /** 做一個指令（同一個 op_id 只做一次）。 */
  apply(envelope: DrawingEnvelope, now: Micros): DrawingApplied;
  /** 每日整理：清掉刪除超過 30 天的；回傳清了幾條。 */
  purge(now: Micros): number;
}

const OP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DRAWING_ID = /^[A-Za-z0-9_-]{8,64}$/;
const opKey = (opId: string) => `drawing:${opId}`;

/** 被拒絕時用：丟出來讓交易退回，什麼都不改（op_id 另外記）。 */
class Reject extends Error {
  readonly code: DrawingCommandReject;
  readonly check: string | undefined;
  constructor(code: DrawingCommandReject, check?: string) {
    super(code);
    this.code = code;
    this.check = check;
  }
}

interface Row { id: string; instrument: string; body: string; revision: number; seq: number; deleted_at: number | null }

/** 存著的一條：讀不懂的 JSON（不該有：只有這裡寫）當成沒有那一條，不刪。 */
function parse(body: string): Drawing | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Drawing : undefined;
  } catch {
    return undefined;
  }
}

export function drawingStore(db: DatabaseSync): DrawingStore {
  const q = {
    alive: db.prepare('SELECT body FROM drawing WHERE deleted_at IS NULL ORDER BY instrument, seq, id'),
    deleted: db.prepare('SELECT body, deleted_at FROM drawing WHERE deleted_at IS NOT NULL AND deleted_at >= ? ORDER BY deleted_at DESC, id'),
    row: db.prepare('SELECT id, instrument, body, revision, seq, deleted_at FROM drawing WHERE id = ?'),
    countInstrument: db.prepare('SELECT count(*) AS n FROM drawing WHERE instrument = ? AND deleted_at IS NULL'),
    countAlive: db.prepare('SELECT count(*) AS n FROM drawing WHERE deleted_at IS NULL'),
    countDeleted: db.prepare('SELECT count(*) AS n FROM drawing WHERE deleted_at IS NOT NULL'),
    insert: db.prepare('INSERT INTO drawing (id, instrument, body, revision, seq, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, NULL)'),
    update: db.prepare('UPDATE drawing SET body = ?, revision = ?, seq = ?, updated_at = ?, deleted_at = ? WHERE id = ?'),
    purge: db.prepare('DELETE FROM drawing WHERE deleted_at IS NOT NULL AND deleted_at < ?'),
    oldestDeleted: db.prepare('DELETE FROM drawing WHERE id IN (SELECT id FROM drawing WHERE deleted_at IS NOT NULL ORDER BY deleted_at, id LIMIT ?)'),
    revision: db.prepare("SELECT value FROM meta WHERE key = 'drawings_revision'"), // leak-ok: meta 表的列名，不是金鑰
    bump: db.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'drawings_revision'"), // leak-ok: meta 表的列名，不是金鑰
    epoch: db.prepare("SELECT value FROM meta WHERE key = 'drawings_epoch'"),
    op: db.prepare('SELECT result FROM watchlist_op WHERE op_id = ?'),
    insertOp: db.prepare('INSERT INTO watchlist_op (op_id, device_id, result, done_at) VALUES (?, ?, ?, ?)'),
  };
  const count = (statement: { get(...args: string[]): unknown }, ...args: string[]) => Number((statement.get(...args) as { n: number }).n);
  const revision = () => Number((q.revision.get() as { value: string }).value);
  const bump = () => { q.bump.run(); return revision(); };

  /** 照指令改；被拒絕時丟出 Reject。回傳結果與要推的變動。 */
  const run = (command: DrawingCommand, now: Micros): { result: Extract<DrawingResult, { ok: true }>; change: DrawingChange } => {
    const checked = (value: unknown): Drawing => {
      const check = checkDrawing(value);
      if (!check.ok) throw new Reject('badDrawing', check.code);
      return check.drawing;
    };
    const roomFor = (instrument: string) => {
      if (count(q.countInstrument, instrument) >= DRAWING_STORE_LIMITS.perInstrument) throw new Reject('tooManyDrawings');
      if (count(q.countAlive) >= DRAWING_STORE_LIMITS.total) throw new Reject('tooManyTotal');
    };
    const existing = (id: unknown): Row => {
      if (typeof id !== 'string' || !DRAWING_ID.test(id)) throw new Reject('badCommand');
      const row = q.row.get(id) as Row | undefined;
      if (!row) throw new Reject('unknownDrawing');
      return row;
    };
    /** 存回一條（body 照原本的欄位、改掉版本與時間）；推給裝置的是存進去的那一份。 */
    const write = (id: string, body: Drawing, lineRevision: number, deletedAt: Micros | null) => {
      const seq = bump();
      const next = { ...body, revision: lineRevision, updatedAt: now } as Drawing;
      q.update.run(JSON.stringify(next), lineRevision, seq, now, deletedAt, id);
      return { seq, next };
    };
    switch (command.op) {
      case 'create': {
        const drawing = checked(command.drawing);
        if (q.row.get(drawing.id)) throw new Reject('drawingExists');
        roomFor(drawing.instrument);
        const seq = bump();
        // 複製一層（不認得的欄位照樣在），改掉版本與時間
        const next = { ...drawing, revision: 1, updatedAt: now } as Drawing;
        q.insert.run(next.id, next.instrument, JSON.stringify(next), 1, seq, now);
        return { result: { ok: true, id: next.id, revision: seq, lineRevision: 1, deleted: false, drawing: next }, change: { revision: seq, drawings: [next], deleted: [] } };
      }
      case 'update': {
        const drawing = checked(command.drawing);
        const row = existing(drawing.id);
        if (row.deleted_at !== null) throw new Reject('drawingDeleted');
        // 換商品是刪掉再畫一條（每檔的上限照商品算）
        if (row.instrument !== drawing.instrument) throw new Reject('badCommand');
        const lineRevision = Number(row.revision) + 1;
        const { seq, next } = write(row.id, drawing, lineRevision, null);
        return { result: { ok: true, id: row.id, revision: seq, lineRevision, deleted: false, drawing: next }, change: { revision: seq, drawings: [next], deleted: [] } };
      }
      case 'delete': {
        const row = existing(command.id);
        if (row.deleted_at !== null) throw new Reject('drawingDeleted');
        const body = parse(row.body);
        if (!body) throw new Reject('unknownDrawing');
        const lineRevision = Number(row.revision) + 1;
        const { seq } = write(row.id, body, lineRevision, now);
        // 刪除區超過上限：先清掉最早刪的（不含這一條：它是最新的）
        const over = count(q.countDeleted) - DRAWING_STORE_LIMITS.deleted;
        if (over > 0) q.oldestDeleted.run(over);
        return {
          result: { ok: true, id: row.id, revision: seq, lineRevision, deleted: true },
          change: { revision: seq, drawings: [], deleted: [{ id: row.id, instrument: row.instrument, revision: lineRevision }] },
        };
      }
      case 'restore': {
        const row = existing(command.id);
        if (row.deleted_at === null) throw new Reject('notDeleted');
        // 超過 30 天的：每日整理還沒清，也當成已經清掉了（查不到、救不回）
        if (Number(row.deleted_at) < now - DRAWING_KEEP_DELETED_MICROS) throw new Reject('unknownDrawing');
        const body = parse(row.body);
        if (!body) throw new Reject('unknownDrawing');
        roomFor(row.instrument);
        const lineRevision = Number(row.revision) + 1;
        const { seq, next } = write(row.id, body, lineRevision, null);
        return { result: { ok: true, id: row.id, revision: seq, lineRevision, deleted: false, drawing: next }, change: { revision: seq, drawings: [next], deleted: [] } };
      }
      default:
        throw new Reject('badCommand');
    }
  };

  /**
   * 重送的指令（同一個 op_id）：成功的照那條線「現在」的樣子回（之後別台改過、刪掉、救回的都算進去），
   * 裝置才不會用舊的結果把別台刪掉的線加回來（獨立查核第 1 輪 R1-1）。做過的指令照樣只記編號，內容從線的表讀。
   * 那條線已經清掉了：照原本的結果回、不帶內容（裝置什麼都不套，等整份）。
   */
  const current = (stored: DrawingResult): DrawingResult => {
    if (!stored.ok) return stored;
    const row = q.row.get(stored.id) as Row | undefined;
    const body = row && parse(row.body);
    if (!row || !body) return { ok: true, id: stored.id, revision: stored.revision, lineRevision: stored.lineRevision, deleted: stored.deleted };
    const revision = Number(row.seq);
    const lineRevision = Number(row.revision);
    return row.deleted_at === null
      ? { ok: true, id: row.id, revision, lineRevision, deleted: false, drawing: body }
      : { ok: true, id: row.id, revision, lineRevision, deleted: true };
  };

  return {
    list() {
      const drawings: Drawing[] = [];
      for (const r of q.alive.all() as { body: string }[]) {
        const d = parse(r.body);
        if (d) drawings.push(d);
      }
      const epoch = (q.epoch.get() as { value: string } | undefined)?.value ?? 'v7';
      return { epoch, revision: revision(), drawings };
    },
    deleted(now) {
      const drawings: { drawing: Drawing; deletedAt: Micros }[] = [];
      for (const r of q.deleted.all(now - DRAWING_KEEP_DELETED_MICROS) as { body: string; deleted_at: number }[]) {
        const d = parse(r.body);
        if (d) drawings.push({ drawing: d, deletedAt: Number(r.deleted_at) });
      }
      return { drawings };
    },
    apply(envelope, now) {
      if (typeof envelope.opId !== 'string' || !OP_ID.test(envelope.opId)) return { result: { ok: false, code: 'badOpId' }, repeated: false };
      const key = opKey(envelope.opId);
      return inTransaction(db, () => {
        const done = q.op.get(key) as { result: string } | undefined;
        if (done) return { result: current(JSON.parse(done.result) as DrawingResult), repeated: true };
        const command = envelope.command as unknown;
        let applied: DrawingApplied;
        if (typeof command !== 'object' || command === null) {
          applied = { result: { ok: false, code: 'badCommand' }, repeated: false };
        } else {
          // 指令做到一半被拒絕：用一個存檔點退回它改過的，op_id 照樣記（重送回一樣的拒絕）
          db.exec('SAVEPOINT drawing_command');
          try {
            const { result, change } = run(command as DrawingCommand, now);
            db.exec('RELEASE drawing_command');
            applied = { result, repeated: false, change };
          } catch (error) {
            db.exec('ROLLBACK TO drawing_command');
            db.exec('RELEASE drawing_command');
            if (!(error instanceof Reject)) throw error;
            const result: DrawingResult = { ok: false, code: error.code };
            if (error.check !== undefined) result.check = error.check as NonNullable<typeof result.check>;
            applied = { result, repeated: false };
          }
        }
        // 做過的指令只記編號（線的內容不記）
        const { drawing: _content, ...stored } = applied.result as DrawingResult & { drawing?: unknown };
        q.insertOp.run(key, envelope.deviceId, JSON.stringify(stored), now);
        return applied;
      });
    },
    purge(now) {
      return Number(q.purge.run(now - DRAWING_KEEP_DELETED_MICROS).changes);
    },
  };
}

