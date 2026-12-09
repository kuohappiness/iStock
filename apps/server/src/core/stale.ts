// 行情停了卻沒斷線（docs/tasks/stale-feed.md）：盤中訂著成交、一陣子一筆即時資料都沒有時，向來源查兩次快照比成交量，
// 有來源自己的證據才判定停了。這裡只管判定；來源狀態、K 棒的缺口與請轉接器重連由核心照判定做（core.ts）。
// - 沉默只決定「要不要查」：午盤冷門股本來就可能好幾分鐘沒成交，不能只看多久沒資料。
// - 判定：兩次快照之間一筆即時資料都沒收到，第二次的成交量卻比第一次大（同一檔、兩次都有回），再等寬限還是沒收到 → missed；
//   查快照連續失敗（來源回斷線或逾時）→ unreachable。被排程器擋下（額度、當天的查詢停了）不算，拉長間隔再看。
// - 查的過程中收到任何即時資料：這次的結果不用，從頭算。
// - 判定之後：基準丟掉（重連的空窗本來就收不到，不算證據），重新取一份再比；成交量沒變大也不當成恢復（冷門股時串流其實還是死的），
//   只是不再加重。真的收到資料、核心放掉（收盤後、換日）才結束。
// - 兩次之間要有同一檔都有回（成交量有得比）才算證據：空的快照、沒有共同的那一檔，當成沒有證據，換基準再看。
import type { InstrumentId, Micros } from '@istock/model';
import type { Logger } from './log.ts';

export interface StaleLimits {
  /** 💡 最後一筆即時資料之後多久沒有新的，就查第一次快照。 */
  quietMicros: number;
  /** 💡 第一次之後多久查第二次；之後沒事時每次加倍，最多 maxGapMicros。 */
  probeGapMicros: number;
  maxGapMicros: number;
  /** 💡 看到成交量變大之後再等多久（晚到的成交還在路上）。 */
  graceMicros: number;
  /** 💡 連續幾次查不到快照就判定停了。 */
  failures: number;
  /** 💡 一次最多查幾檔。 */
  instruments: number;
}

export const DEFAULT_STALE_LIMITS: StaleLimits = {
  quietMicros: 60_000_000, probeGapMicros: 30_000_000, maxGapMicros: 300_000_000, graceMicros: 3_000_000, failures: 2, instruments: 20,
};

export type StaleEvidence = 'missed' | 'unreachable';

/** 查快照的結果：成功帶每一檔的累計成交量；失敗分「查不到來源」（unreachable）與其他（被擋下，不算）。 */
export type ProbeResult = { ok: true; volumes: ReadonlyMap<InstrumentId, number> } | { ok: false; unreachable: boolean };

export interface StaleWatchOptions {
  systemNow(): Micros;
  /** 現在要不要看（連續競價、有訂到的成交、來源連著或已經判定停了）。 */
  watching(): boolean;
  /** 要比的那幾檔（已經照優先排好、取好數量）。 */
  instruments(): InstrumentId[];
  probe(ids: readonly InstrumentId[]): Promise<ProbeResult>;
  /** 判定停了：missed 每次都叫（attempt 加一）；unreachable 只在還沒判定停了時叫。quietMicros 是多久沒資料了。 */
  onStale(evidence: StaleEvidence, attempt: number, quietMicros: Micros): void;
  limits?: Partial<StaleLimits>;
  log?: Logger | undefined;
}

export interface StaleWatch {
  /** 收到一筆即時資料（at 是系統時鐘）；回傳 true 表示原本判定停了（核心要當成恢復）。每一筆都叫，只做幾個指定。 */
  data(at: Micros): boolean;
  /** 核心每次 tick 叫：該查就查、寬限到了就判定。 */
  tick(): void;
  /** 換日、收盤後放掉：清掉判定、次數與查到一半的結果；回傳原本是不是判定停了。 */
  reset(): boolean;
  /** 兩次快照之間有別的原因收不到資料（電腦睡著、來源狀態變了）：基準與查到一半的作廢，判定與次數留著。判定的當下（onStale 裡）不做。 */
  rebase(): void;
  /** 這一檔剛訂到（之前的成交本來就收不到）：只把它從基準拿掉，其他照舊。 */
  forget(instrument: InstrumentId): void;
  /** 查到一半的那一次回來（測試用）。 */
  idle(): Promise<void>;
  readonly stale: boolean;
  readonly attempt: number;
  readonly limits: StaleLimits;
}

export function createStaleWatch(options: StaleWatchOptions): StaleWatch {
  const limits = { ...DEFAULT_STALE_LIMITS, ...options.limits };
  const { log } = options;
  /** 最後一筆即時資料（系統時鐘）。 */
  let lastData: Micros | undefined;
  /** 這一段開始看的時間：沉默從 lastData 與它取晚的算（開盤、重新連上時從那時算）。 */
  let armedAt: Micros | undefined;
  /** 上一次查到的成交量（基準）。 */
  let baseline: ReadonlyMap<InstrumentId, number> | undefined;
  /** 下一次可以查的時間；undefined 是照沉默算。 */
  let nextAt: Micros | undefined;
  let gap = limits.probeGapMicros;
  let failures = 0;
  let probing = false;
  /** 每次收到資料、放掉時加一：查到一半的結果對不上就不用。 */
  let epoch = 0;
  /** 看到成交量變大、等寬限的那一次。 */
  let pending: { at: Micros } | undefined;
  let stale = false;
  let attempt = 0;
  let inflight: Promise<void> | undefined;
  /** 正在叫 onStale：那時核心改來源狀態引起的 rebase 不算（自己剛排好的下一次不作廢）。 */
  let notifying = false;
  const notify = (evidence: StaleEvidence, now: Micros) => {
    notifying = true;
    try { options.onStale(evidence, attempt, quietFor(now)); } finally { notifying = false; }
  };

  const clear = () => {
    baseline = undefined;
    nextAt = undefined;
    failures = 0;
    pending = undefined;
    if (probing) { probing = false; epoch++; }
  };

  const quietFor = (now: Micros) => now - Math.max(lastData ?? -Infinity, armedAt ?? now);

  /** 查詢的結果；下一次的時間從這次開始查的時候算（查得久不會把間隔拉長）。 */
  const handle = (result: ProbeResult, startedAt: Micros) => {
    const now = options.systemNow();
    if (!result.ok) {
      if (!result.unreachable) {
        // 被排程器擋下（額度、當天的查詢停了）：不是來源的證據，拉長間隔、基準重來。
        baseline = undefined;
        failures = 0;
        nextAt = startedAt + limits.maxGapMicros;
        return;
      }
      failures++;
      nextAt = startedAt + limits.probeGapMicros;
      if (failures >= limits.failures && !stale) {
        // 判定前的基準包含重連的空窗，不能拿來比（和 missed 一樣丟掉）。
        baseline = undefined;
        stale = true;
        attempt++;
        notify('unreachable', now);
      }
      return;
    }
    failures = 0;
    const previous = baseline;
    baseline = result.volumes;
    let common = 0;
    let grew = false;
    for (const [id, volume] of result.volumes) {
      const before = previous?.get(id);
      if (before === undefined) continue;
      common++;
      if (volume > before) { grew = true; break; }
    }
    // 沒有基準、或沒有一檔兩次都有回：沒有證據，用這一份當基準再看。已經有基準卻又沒得比（例如休市日快照的日期都對不上、
    // 回空的）時間隔照樣拉長，不一直每 30 秒查。
    if (common === 0) {
      if (previous !== undefined) gap = Math.min(gap * 2, limits.maxGapMicros);
      nextAt = startedAt + gap;
      return;
    }
    if (grew) { pending = { at: now + limits.graceMicros }; return; }
    // 成交量沒變大：市場本來就安靜，間隔拉長。判定停了的話維持（不當成恢復、也不再加重）。
    gap = Math.min(gap * 2, limits.maxGapMicros);
    nextAt = startedAt + gap;
  };

  return {
    get stale() { return stale; },
    get attempt() { return attempt; },
    limits,

    data(at) {
      lastData = at;
      if (baseline !== undefined || nextAt !== undefined || probing || pending !== undefined || failures !== 0) clear();
      gap = limits.probeGapMicros;
      if (!stale && attempt === 0) return false;
      const was = stale;
      stale = false;
      attempt = 0;
      return was;
    },

    tick() {
      if (!options.watching()) {
        armedAt = undefined;
        clear();
        // 還沒判定時，下一段（例如斷線又連上）從 30 秒的間隔重新開始；判定之後加倍的間隔留著。
        if (!stale) gap = limits.probeGapMicros;
        return;
      }
      const now = options.systemNow();
      armedAt ??= now;
      if (probing) return;
      if (pending) {
        if (now < pending.at) return;
        // 基準丟掉：重連的那幾秒本來就收不到，下一次比對要從重連之後的快照算。
        baseline = undefined;
        pending = undefined;
        stale = true;
        attempt++;
        nextAt = now + gap;
        gap = Math.min(gap * 2, limits.maxGapMicros);
        notify('missed', now);
        return;
      }
      if (now < (nextAt ?? Math.max(lastData ?? -Infinity, armedAt) + limits.quietMicros)) return;
      const ids = options.instruments();
      if (!ids.length) return;
      probing = true;
      const mine = ++epoch;
      const done = (result: ProbeResult) => {
        if (mine !== epoch) return;
        probing = false;
        handle(result, now);
      };
      const run = options.probe(ids).then(done, (error: unknown) => {
        log?.error('core.stale-probe-failed', error);
        done({ ok: false, unreachable: false });
      });
      inflight = run;
      void run.finally(() => { if (inflight === run) inflight = undefined; });
    },

    rebase() { if (!notifying) clear(); },
    forget(instrument) {
      if (!baseline?.has(instrument)) return;
      const next = new Map(baseline);
      next.delete(instrument);
      // 拿到空的就當成沒有基準（不然下一次會被當成「有基準卻沒得比」而拉長間隔）。
      baseline = next.size ? next : undefined;
    },
    idle: async () => { await inflight; },

    reset() {
      const was = stale;
      clear();
      gap = limits.probeGapMicros;
      armedAt = undefined;
      stale = false;
      attempt = 0;
      return was;
    },
  };
}
