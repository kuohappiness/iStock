// 只給台股用的工具（全市場 1 分 K、即時和歷史的比對、量測）挑商品：同一份市場規則的才算。
// 期貨 15:00 就換日、夜盤算隔天，照台股收盤算的這些工具挑到它會查錯天、比錯。
import type { InstrumentId } from '@istock/model';
import { marketOf, parseInstrumentId } from '@istock/model';

export const isTw = (instrument: InstrumentId): boolean => marketOf(parseInstrumentId(instrument).venue) === marketOf('TWSE');
