// 工具列上的工具（照這個順序排）。第 4 段先放趨勢線、水平線、射線；第 5 段加其他的（每種一個檔）。
import { hline } from './hline.ts';
import { ray } from './ray.ts';
import { trend } from './trend.ts';
import type { ToolDef } from './types.ts';

export type { ToolDef } from './types.ts';
export const TOOLS: readonly ToolDef[] = [trend, hline, ray];
export const toolOf = (kind: string): ToolDef | undefined => TOOLS.find((t) => t.kind === kind);
