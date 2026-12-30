// 交易分析的入口（docs/tasks/trade-analysis.md 3.10）：把模組的查詢送給伺服器、等回答。和庫存一樣只經過帳務的入口（account.ts）給寫了 account.read 的模組，
// 只在記憶體：這裡不留查過的結果，也不寫 log。不另外限時：等的時候斷線、清掉、換了新的一份，都馬上回，之後才到的回答丟掉。
import type { AnalysisAccess, AnalysisCommand, AnalysisCommandResult, AnalysisQuery, AnalysisQueryReject, AnalysisReply, AnalysisState, DeviceMessage, ServerMessage } from '@istock/sdk';

export type AnalysisMessage = Extract<ServerMessage, { type: 'analysis' | 'analysis.reply' | 'analysis.result' }>;
type CommandReply = AnalysisCommandResult | { ok: false; code: 'disconnected' };

export interface AnalysisClient extends AnalysisAccess {
  receive(message: AnalysisMessage): void;
  /** 斷線了：等著的都回 disconnected；state 留著（畫面照樣看得到上次的）。 */
  disconnected(): void;
}

/** send 送不出去（沒連上）時回 false。notify 是登記的人的通知，丟錯由那邊接。 */
export function createAnalysis(send: (message: DeviceMessage) => boolean, notify: (listeners: Iterable<() => void>) => void, newId: () => string = () => crypto.randomUUID()): AnalysisClient {
  let state: AnalysisState | null = null;
  let nextId = 1;
  const listeners = new Set<() => void>();
  const asked = new Map<number, (reply: AnalysisReply) => void>();
  const commands = new Map<string, (result: CommandReply) => void>();
  const giveUp = (code: AnalysisQueryReject) => { const all = [...asked.values()]; asked.clear(); for (const done of all) done({ ok: false, code }); };
  return {
    state: () => state,
    onChange(listener) { const fn = () => listener(); listeners.add(fn); return () => { listeners.delete(fn); }; },
    query(kind, ask) {
      const revision = state?.revision ?? null;
      if (revision === null) return Promise.resolve({ ok: false, code: 'notReady' });
      return new Promise((resolve) => {
        const id = nextId++;
        asked.set(id, resolve as (reply: AnalysisReply) => void);
        // kind 在後面：ask 多帶的欄位蓋不掉它
        if (!send({ type: 'analysis.query', id, revision, query: { ...ask, kind } as AnalysisQuery })) { asked.delete(id); resolve({ ok: false, code: 'disconnected' }); }
      });
    },
    command(command: AnalysisCommand) {
      return new Promise((resolve) => {
        const opId = newId();
        commands.set(opId, resolve);
        if (!send({ type: 'analysis.command', opId, command })) { commands.delete(opId); resolve({ ok: false, code: 'disconnected' }); }
      });
    },
    receive(message) {
      switch (message.type) {
        case 'analysis': {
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
    disconnected() {
      giveUp('disconnected');
      const all = [...commands.values()];
      commands.clear();
      for (const done of all) done({ ok: false, code: 'disconnected' });
    },
  };
}
