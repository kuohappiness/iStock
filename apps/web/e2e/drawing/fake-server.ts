// 畫線測試頁的假伺服器（畫線第 4 段）：照伺服器的規則（apps/server/src/core/drawings.ts）回指令的結果與推播，簡化成記憶體裡的一份。
// 結果與推播下一個工作才送（像網路），測試可以關掉連線、看送出去的指令。
import type { DeletedDrawingsResponse, Drawing, DrawingChannel, DrawingChannelEvents, DrawingCommandMessage, DrawingResult, DrawingsResponse } from '@istock/sdk';

/** limit：每檔最多幾條（伺服器是 500；測試給小的，看被拒絕時的提示）。 */
export function fakeServer(initial: readonly Drawing[], limit = 500) {
  const lines = new Map<string, Drawing>();
  const deleted = new Map<string, Drawing>();
  let revision = 0;
  for (const d of initial) { revision++; lines.set(d.id, { ...structuredClone(d), revision: 1 }); }
  const listeners = new Set<DrawingChannelEvents>();
  const sent: DrawingCommandMessage[] = [];
  const done = new Map<string, DrawingResult>();
  const state = { open: true };

  const apply = (m: DrawingCommandMessage): DrawingResult => {
    const prior = done.get(m.opId);
    if (prior) return prior;
    const c = m.command;
    const id = c.op === 'create' || c.op === 'update' ? c.drawing.id : c.id;
    const before = lines.get(id);
    let result: DrawingResult;
    if (c.op === 'create') {
      if (before || deleted.has(id)) return { ok: false, code: 'drawingExists' };
      if ([...lines.values()].filter((d) => d.instrument === c.drawing.instrument).length >= limit) return { ok: false, code: 'tooManyDrawings' };
      revision++;
      const d = { ...c.drawing, revision: 1 };
      lines.set(id, d);
      result = { ok: true, id, revision, lineRevision: 1, deleted: false, drawing: d };
    } else if (c.op === 'update') {
      if (!before) return { ok: false, code: deleted.has(id) ? 'drawingDeleted' : 'unknownDrawing' };
      revision++;
      const d = { ...c.drawing, revision: before.revision + 1 };
      lines.set(id, d);
      result = { ok: true, id, revision, lineRevision: d.revision, deleted: false, drawing: d };
    } else if (c.op === 'delete') {
      if (!before) return { ok: false, code: 'unknownDrawing' };
      revision++;
      lines.delete(id);
      const d = { ...before, revision: before.revision + 1 };
      deleted.set(id, d);
      result = { ok: true, id, revision, lineRevision: d.revision, deleted: true };
    } else {
      const gone = deleted.get(id);
      if (!gone) return { ok: false, code: before ? 'notDeleted' : 'unknownDrawing' };
      revision++;
      deleted.delete(id);
      const d = { ...gone, revision: gone.revision + 1 };
      lines.set(id, d);
      result = { ok: true, id, revision, lineRevision: d.revision, deleted: false, drawing: d };
    }
    done.set(m.opId, result);
    return result;
  };

  const channel: DrawingChannel = {
    storageName: undefined,
    get open() { return state.open; },
    send(m) {
      if (!state.open) return false;
      sent.push(structuredClone(m));
      const result = apply(structuredClone(m));
      // 刪掉的是哪一檔：送出當下記好（結果晚到時那一條可能已經被救回、不在刪除區；查核第 1 輪必修 2）
      const instrument = result.ok && result.deleted ? deleted.get(result.id)?.instrument : undefined;
      setTimeout(() => {
        for (const l of [...listeners]) l.result(m.opId, result);
        if (!result.ok) return;
        const change = result.deleted
          ? { revision: result.revision, drawings: [], deleted: [{ id: result.id, instrument: instrument!, revision: result.lineRevision }] }
          : { revision: result.revision, drawings: [result.drawing!], deleted: [] };
        for (const l of [...listeners]) l.change(change);
      }, 0);
      return true;
    },
    fetchAll: async (): Promise<DrawingsResponse> => ({ epoch: 'e1', revision, drawings: [...lines.values()].map((d) => structuredClone(d)) }),
    fetchDeleted: async (): Promise<DeletedDrawingsResponse> => ({ drawings: [...deleted.values()].map((d) => ({ drawing: structuredClone(d), deletedAt: 0 })) }),
    listen(events) { listeners.add(events); return () => { listeners.delete(events); }; },
  };
  return {
    channel,
    sent,
    lines: () => [...lines.values()].map((d) => structuredClone(d)),
    deletedIds: () => [...deleted.keys()],
    /** 斷線、連上。 */
    setOpen(open: boolean) {
      state.open = open;
      for (const l of [...listeners]) if (open) l.open(); else l.close();
    },
  };
}
