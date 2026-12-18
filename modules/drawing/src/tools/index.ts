// 工具列上的工具（照這個順序排，P11-O）：趨勢線、水平線、射線、平行通道、矩形、文字、量尺、買賣點（每種一個檔）。
import { channel } from './channel.ts';
import { hline } from './hline.ts';
import { mark } from './mark.ts';
import { measure } from './measure.ts';
import { ray } from './ray.ts';
import { rect } from './rect.ts';
import { text } from './text.ts';
import { trend } from './trend.ts';
import type { ToolDef } from './types.ts';

export type { ToolDef } from './types.ts';
export const TOOLS: readonly ToolDef[] = [trend, hline, ray, channel, rect, text, measure, mark];
export const toolOf = (kind: string): ToolDef | undefined => TOOLS.find((t) => t.kind === kind);
