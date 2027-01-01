// 交易分析的入口（docs/tasks/trade-analysis.md 3.10）：把模組的查詢送給伺服器、等回答。和庫存一樣只經過帳務的入口（account.ts）給寫了 account.read 的模組，
// 只在記憶體：這裡不留查過的結果，也不寫 log。等的時候斷線、清掉、換了新的一份，查詢都馬上回；之後才到的回答丟掉。
import type { AnalysisAccess, AnalysisCommandResult, AnalysisQuery, AnalysisQueryReject, AnalysisReply, AnalysisState, DeviceMessage, ServerMessage } from '@istock/sdk';

export type AnalysisMessage = Extract<ServerMessage, { type: 'analysis' | 'analysis.reply' | 'analysis.result' }>;
/** 查詢最多等多久。存設定不限時：晚上收集時伺服器要排隊。 */
export const QUERY_TIMEOUT_MS = 60_000;

export interface AnalysisClient extends AnalysisAccess {
  receive(message: AnalysisMessage): void;
  /** 連上了、斷線了。斷線時等著的都回 disconnected；state 留著（畫面照樣看得到上次的）。 */
  link(open: boolean): void;
}

const badNumber = (v: unknown): boolean => (typeof v === 'number' ? !Number.isFinite(v) : typeof v === 'object' && v !== null && Object.values(v).some(badNumber));

/** send 送不出去（沒連上）時回 false。notify 是登記的人的通知，丟錯由那邊接。 */
export function createAnalysis(send: (message: DeviceMessage) => boolean, notify: (listeners: Iterable<() => void>) => void, newId: () => string = () => crypto.randomUUID()): AnalysisClient {
  let state: AnalysisState | null = null;
  let open = false;
  /** 這一次連線收到過 analysis：沒收到就不送，舊的伺服器不認得查詢，也不會回答。 */
  let announced = false;
  let nextId = 1;
  const listeners = new Set<() => void>();
  const asked = new Map<number, (reply: AnalysisReply) => void>();
  const commands = new Map<string, (result: AnalysisCommandResult) => void>();
  const giveUp = (code: AnalysisQueryReject) => { const all = [...asked.values()]; asked.clear(); for (const done of all) done({ ok: false, code }); };
  return {
    state: () => state,
    onChange(listener) { const fn = () => listener(); listeners.add(fn); return () => { listeners.delete(fn); }; },
    query(kind, ask) {
      const revision = state?.revision ?? null;
      if (!open) return Promise.resolve({ ok: false, code: 'disconnected' });
      if (!announced || (revision === null && !state?.outdated)) return Promise.resolve({ ok: false, code: 'notReady' });
      return new Promise((resolve) => {
        const id = nextId++;
        const timer = setTimeout(() => { asked.delete(id); resolve({ ok: false, code: 'timeout' }); }, QUERY_TIMEOUT_MS);
        asked.set(id, (reply) => { clearTimeout(timer); resolve(reply as never); });
        // kind 在後面：ask 多帶的欄位蓋不掉它
        if (!send({ type: 'analysis.query', id, revision, query: { ...ask, kind } as AnalysisQuery })) { clearTimeout(timer); asked.delete(id); resolve({ ok: false, code: 'disconnected' }); }
      });
    },
    command(command) {
      if (!open) return Promise.resolve({ ok: false, code: 'disconnected' });
      if (!announced || state === null) return Promise.resolve({ ok: false, code: 'notReady' });
      // JSON 會把 NaN、無限大寫成 null：填錯的數字在這裡擋下
      if (badNumber(command)) return Promise.resolve({ ok: false, code: 'badCommand' });
      return new Promise((resolve) => {
        const opId = newId();
        commands.set(opId, resolve);
        if (!send({ type: 'analysis.command', opId, command })) { commands.delete(opId); resolve({ ok: false, code: 'disconnected' }); }
      });
    },
    receive(message) {
      switch (message.type) {
        case 'analysis': {
          open = announced = true;
          const before = state?.revision ?? null;
          state = message.state;
          const now = state?.revision ?? null;
          // 段的 id 只在同一份裡有效：問的是舊的那一份，回答來了也不能用
          if (now !== before) giveUp(now === null ? 'notReady' : 'stale');
          notify([...listeners]);
          return;
        }
        case 'analysis.reply': {
          const done = asked.get(message.id);
          asked.delete(message.id);
          done?.(message.reply);
          return;
        }
        case 'analysis.result': {
          if (message.opId === null) return;
          const done = commands.get(message.opId);
          commands.delete(message.opId);
          done?.(message.result);
        }
      }
    },
    link(next) {
      open = next;
      if (next) return;
      announced = false;
      giveUp('disconnected');
      const all = [...commands.values()];
      commands.clear();
      for (const done of all) done({ ok: false, code: 'disconnected' });
    },
  };
}
