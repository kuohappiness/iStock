// 證交所與櫃買中心的公開資料接進伺服器（docs/tasks/twse-tpex-adapter.md 3.7，P2）。
// 管理指令：
// - exchange-check：抓官方的事件表（同一天抓過就用存下來的；refresh 重抓），和現在存的事件、FinLab 上次從頭補齊的還原倍數比。
//   印各類的檔數；detail 才印代號與日子（只給使用者自己的視窗，不寫 log）。要先在同一次開機裡跑過 finlab-sync full。
// 這一段不寫進 market.sqlite：幾個來源誰優先等 P3 看完結果再定（3.3）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FinlabHistory } from '@istock/adapter-finlab';
import { createSiteClient, fetchOfficialEvents, judge, REPORTS, toCorporateActions } from '@istock/adapter-twse-tpex';
import type { FetchEventsResult, SiteClientOptions } from '@istock/adapter-twse-tpex';
import type { CorporateAction, InstrumentId } from '@istock/sdk';
import { localParts } from '@istock/sdk';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { CommandHost } from '../server.ts';

export interface ExchangeServerOptions {
  /** 測試：假的網站與時鐘。 */
  client?: SiteClientOptions;
  /** 微秒。 */
  systemNow?: () => number;
}

const CACHE_VERSION = 1;

export function exchangeCommands(host: CommandHost, finlab: Pick<FinlabHistory, 'checkRatios'> | undefined, options: ExchangeServerOptions = {}): Record<string, AdminCommand> {
  const dir = join(host.dataDir, 'exchange');
  const cacheFile = join(dir, 'events.json');
  const now = options.systemNow ?? (() => Date.now() * 1000);
  let running = false;

  const officialEvents = async (refresh: boolean): Promise<FetchEventsResult & { cached: boolean }> => {
    const today = localParts(now(), 'TWSE').day;
    if (!refresh && existsSync(cacheFile)) {
      try {
        const saved = JSON.parse(readFileSync(cacheFile, 'utf8')) as { v?: number; day?: string } & FetchEventsResult;
        if (saved.v === CACHE_VERSION && saved.day === today && Array.isArray(saved.rows) && Array.isArray(saved.reports)) return { rows: saved.rows, reports: saved.reports, cached: true };
      } catch { /* 壞掉就重抓 */ }
    }
    const result = await fetchOfficialEvents(createSiteClient(options.client), { today });
    if (result.reports.every((r) => r.result === 'ok')) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(cacheFile, JSON.stringify({ v: CACHE_VERSION, day: today, ...result }));
    }
    host.log.info('exchange.fetch', { reports: result.reports.length, rows: result.rows.length, failed: result.reports.filter((r) => r.result !== 'ok').length });
    return { ...result, cached: false };
  };

  return {
    'exchange-check': async (args) => {
      const ratios = finlab?.checkRatios() ?? new Map();
      if (!ratios.size) throw new AdminError('還沒有 FinLab 的核對結果：先跑 istock-admin finlab-sync full（同一次開機）');
      if (running) throw new AdminError('已經在跑了');
      running = true;
      try {
        const fetched = await officialEvents(args.refresh === true);
        const converted = toCorporateActions(fetched.rows, host.core.instrumentList());
        const ours = new Map<InstrumentId, CorporateAction[]>();
        for (const id of ratios.keys()) ours.set(id, await host.storage.loadCorporateActions(id));
        const earliest = (kind: CorporateAction['kind'], instrument: InstrumentId) => {
          const venue = instrument.split(':')[0];
          const report = REPORTS.find((r) => r.venue === venue && r.kind === kind);
          return report && fetched.reports.some((o) => o.report === report.id && o.result === 'ok') ? report.earliest : undefined;
        };
        const { summary, verdicts } = judge({ finlab: ratios, ours: (i) => ours.get(i) ?? [], official: converted.actions, coverage: earliest });
        return {
          cached: fetched.cached,
          reports: fetched.reports,
          official: { rows: fetched.rows.length, unknownCodes: converted.unknownCodes, offTick: converted.offTick, duplicates: converted.duplicates },
          summary,
          ...(args.detail === true ? { verdicts } : {}),
        };
      } finally {
        running = false;
      }
    },
  };
}
