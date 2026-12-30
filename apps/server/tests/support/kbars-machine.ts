// K 棒資料模組換機器的測試共用：一台有自己資料庫的機器，與已經把檔放上（假的）私人 repo 的那一台。
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Bar, Instrument } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import type { CommandHost } from '../../src/server.ts';
import { createKbars } from '../../src/sources/kbars.ts';
import { markMinuteDirty } from '../../src/sources/minute-dirty.ts';
import { openTestStorage, tempDir } from '../harness.ts';
import { fakeGitHub } from './fake-github.ts';

export const REPO = 'owner0000/kbar-module';
export const instrument = (venue: string, symbol: string) => ({ type: 'instrument', v: 0, ts: 0, instrument: `${venue}:${symbol}`, symbol, venue, name: '甲', kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW' }) as unknown as Instrument;
export const [A, B] = [instrument('TWSE', '000077'), instrument('TPEX', '000088')];
export const daily = (inst: Instrument, day: string): Bar => ({
  type: 'bar', v: 0, instrument: inst.instrument, source: 'exchange', interval: '1d', ts: localToMicros(inst.venue, day, 13, 30), start: localToMicros(inst.venue, day),
  tradingDay: day, open: 1002, high: 1010, low: 995, close: 1002, volume: 3000, final: true,
});
export const minutes = (day: string) => [[9, 0, 1000, 1010, 995, 1005], [13, 29, 1005, 1008, 1000, 1002]].map(([h, m, open, high, low, close]): Bar => {
  const start = localToMicros('TWSE', day, h!, m!);
  return { type: 'bar', v: 0, instrument: A.instrument, source: 'sinopac', interval: '1m', start, ts: start + 60_000_000, tradingDay: day, open: open!, high: high!, low: low!, close: close!, volume: 1000, final: true };
});

export type Status = { running: boolean; standby: boolean; restore: { state: string; files?: number }; job: { what: string; file?: string; error?: string; result: any }; manifest: { full: { name: string }; updates: { name: string }[]; minute?: { files: { month: string }[] } } | null };

export async function machine(t: TestContext, clock: { now: number }, hub: ReturnType<typeof fakeGitHub>, list = [A, B], minuteBusy = () => false) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const instruments = [...list];
  const auto: { tick?: () => Promise<void> } = {};
  const host = { dataDir: dir, storage, core: { instrumentList: () => instruments }, log: { info() {}, warn() {} }, onStop() {}, vault: () => ({ get: () => '0000-token' }) } as unknown as CommandHost; // leak-ok: 測試用的假金鑰
  const { commands } = createKbars(host, { systemNow: () => clock.now, exchangeBusy: async () => false, minuteBusy, publishFetch: hub.fetch, setTimer: (fn) => { auto.tick = fn; return 1; }, clearTimer: () => {} });
  const settle = async () => {
    for (let i = 0; i < 1000; i++) {
      const s = await commands['kbars-status']!({}) as Status;
      if (!s.running) return s;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('沒跑完');
  };
  const run = async (name: string, args = {}) => { await commands[name]!(args); return settle(); };
  const days = async (inst: Instrument) => (await storage.readBars({ instrument: inst.instrument, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER })).bars.map((b) => b.tradingDay);
  const synced = (at: number) => storage.setSetting('exchange.status', JSON.stringify({ lastResult: 'ok', lastSuccessAt: at }));
  return { dir, storage, commands, settle, run, days, instruments, synced, tick: async () => { await auto.tick!(); return settle(); }, kbars: () => readdirSync(join(dir, 'kbars')).sort() };
}
/** 原本那一台：一個完整檔、一個更新檔、一個月的 1 分 K，都傳上去了。 */
export async function published(t: TestContext) {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const hub = fakeGitHub('0000-token');
  const old = await machine(t, clock, hub);
  await old.storage.importDailyBars([daily(A, '2026-12-01'), daily(B, '2026-12-01')]);
  await old.storage.importMinuteBars(minutes('2026-12-01'));
  await old.storage.setSetting('kbars.repo', REPO);
  await old.run('kbars-export', { full: true });
  await old.storage.importDailyBars([daily(A, '2026-12-02'), daily(B, '2026-12-02')]);
  await old.run('kbars-export');
  await markMinuteDirty(old.storage, ['2026-12']);
  const s = await old.run('kbars-minute-export');
  assert.equal(s.job.result.published.uploaded, 1);
  return { clock, hub, old };
}
