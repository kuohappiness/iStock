// 還沒拿到、拿不到時寫什麼。
import type { AnalysisQueryReject } from '@istock/sdk';
import { h, link } from '../dom.ts';
import type { Env } from '../env.ts';

const TEXT: Readonly<Record<AnalysisQueryReject, string>> = {
  notReady: '伺服器還沒算好，算好會自己出現。', stale: '伺服器剛換了新的一份，正在重拿。', badQuery: '伺服器看不懂這個問法，可能要更新。', busy: '伺服器正在忙。',
  failed: '伺服器算的時候出錯了。', disconnected: '和伺服器斷線了，連上會自己再拿。', timeout: '等了 1 分鐘還沒有回答。',
};
export const waiting = (env: Pick<Env, 'store'>, error?: AnalysisQueryReject): HTMLElement =>
  h('p', { class: 'ta-empty', role: 'status' }, error ? TEXT[error] : '正在拿資料…', error && error !== 'disconnected' && error !== 'notReady' && link('retry', '再試一次', () => env.store.retry()));
