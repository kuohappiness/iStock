import type { AnalysisQueryReject } from '@istock/model';

/** 沒有答案的回答，寫成 JSON 的文字（answers.ts 回的也是文字）。 */
export const refused = (code: AnalysisQueryReject): string => JSON.stringify({ ok: false, code });
