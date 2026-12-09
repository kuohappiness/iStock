// 行情停了卻沒斷線（docs/tasks/stale-feed.md）：盤中訂著成交、一陣子一筆即時資料都沒有時，向來源查兩次快照比成交量，
// 有來源自己的證據才判定停了。這裡只管判定；來源狀態、K 棒的缺口與請轉接器重連由核心照判定做（core.ts）。
// - 沉默只決定「要不要查」：午盤冷門股本來就可能好幾分鐘沒成交，不能只看多久沒資料。
// - 判定：兩次快照之間一筆即時資料都沒收到，第二次的成交量卻比第一次大（同一檔、兩次都有回），再等寬限還是沒收到 → missed；
//   查快照連續失敗（來源回斷線或逾時）→ unreachable。被排程器擋下（額度、當天的查詢停了）不算，拉長間隔再看。
// - 查的過程中收到任何即時資料：這次的結果不用，從頭算。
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
  /** 判定停了之後還沒收到資料，但兩次快照的成交量沒變大（市場本來就安靜）：當成恢復。 */
  onQuiet(): void;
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
  let pending: { at: Micros; volumes: ReadonlyMap<InstrumentId, number> } | undefined;
  let stale = false;
  let attempt = 0;

  const clear = () => {
    baseline = undefined;
    nextAt = undefined;
    gap = limits.probeGapMicros;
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
        stale = true;
        attempt++;
        options.onStale('unreachable', attempt, quietFor(now));
      }
      return;
    }
    failures = 0;
    const previous = baseline;
    baseline = result.volumes;
    if (!previous) { nextAt = startedAt + gap; return; }
    let grew = false;
    for (const [id, volume] of result.volumes) {
      const before = previous.get(id);
      if (before !== undefined && volume > before) { grew = true; break; }
    }
    if (grew) { pending = { at: now + limits.graceMicros, volumes: result.volumes }; return; }
    // 成交量沒變大：市場本來就安靜。判定停了的話當成恢復（次數留著，真的收到資料才歸零）。
    if (stale) {
      stale = false;
      options.onQuiet();
    }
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
        return;
      }
      const now = options.systemNow();
      armedAt ??= now;
      if (probing) return;
      if (pending) {
        if (now < pending.at) return;
        baseline = pending.volumes;
        pending = undefined;
        stale = true;
        attempt++;
        nextAt = now + gap;
        gap = Math.min(gap * 2, limits.maxGapMicros);
        options.onStale('missed', attempt, quietFor(now));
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
      options.probe(ids).then(done, (error: unknown) => {
        log?.error('core.stale-probe-failed', error);
        done({ ok: false, unreachable: false });
      });
    },

    reset() {
      const was = stale;
      clear();
      armedAt = undefined;
      stale = false;
      attempt = 0;
      return was;
    },
  };
}
