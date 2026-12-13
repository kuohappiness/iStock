// userdata.sqlite 的範例產生器（docs/tasks/skeleton.md 3b 第 5 點、code-quality〈寫規格〉）：apps/server/tests/fixtures/userdata/ 的每一份
// 都由這裡產生，第一行寫產生器、種子與參數，pnpm fixtures:check 照第一行重新產生、逐字比對。
// 內容是一串自選股的指令（照順序做都會成功）、配對過的裝置與停掉查詢的狀態，加上做完之後應該有的清單（expected）；
// 往返與冪等的測試對清單裡的每一份都跑。expected 由這裡自己的一份簡單的清單（陣列，不經過資料庫）照指令算出來，
// 是測試的獨立預期值：資料庫寫錯、讀錯，兩邊錯得一樣也會被抓到。
// 都是編出來的：商品代碼照格式隨機組，裝置的名稱是「裝置 N」，鑰匙的雜湊是隨機的位元組。
import type { GroupLive } from '@istock/model';
import { NOTE_LIMITS } from '@istock/model';
import type { CommandEnvelope, WatchlistCommand } from './userdata-db.ts';
import { LIMITS } from './userdata-db.ts';

export interface UserdataFixtureParams {
  groups: number;
  itemsPerGroup: number;
  devices: number;
  /** 群組名稱用中文、表情符號與剛好 50 個字的。 */
  unicode?: boolean;
  /** 加上移除、排序、改名、刪群組、群組排序。 */
  churn?: boolean;
  /** 有一台裝置撤銷了。 */
  revoked?: boolean;
  halt?: boolean;
  /** 群組輪流設成一直即時、只要快照、自動（第 2 段的即時設定；自動的那幾組是設了一直即時又改回來）。 */
  live?: boolean;
  /**
   * 備註（第 4 段）：每組第一檔寫一句，其中一句改寫、一句刪掉，再寫一檔不在任何一組的；unicode 時多一句剛好 100 個字的表情符號
   * （每個字佔 2 個 UTF-16 單位）。寫在 churn 之前：被移除的股票備註照樣留著。
   */
  notes?: boolean;
}

export interface UserdataFixture {
  commands: CommandEnvelope[];
  /** 指令都做完之後的清單：群組照順序，每個群組的位置、版本與項目的順序。 */
  expected: {
    groupsRevision: number;
    groups: { id: string; name: string; position: number; revision: number; live: GroupLive; items: string[] }[];
    /** 備註：代碼 → 那一句（沒有備註的不列）。 */
    notes: Record<string, string>;
  };
  devices: { id: string; label: string; keyHash: string; createdAt: number; lastSeenAt?: number; revokedAt?: number }[];
  halts: { source: string; tradingDay: string; reason: 'rateLimited' | 'empty'; haltedAt: number }[];
}

/** mulberry32：同一個種子產生同一串數字。 */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]! };
}

const UNICODE_NAMES = ['電子股', '金融 ETF', '🚀 觀察', '長期持有', '高股息'];
const BASE_TIME = 1_796_000_000_000_000;

export function generate(seed: number, params: UserdataFixtureParams): UserdataFixture {
  const r = rng(seed);
  const commands: CommandEnvelope[] = [];
  let op = 0;
  const devices = Array.from({ length: Math.max(1, params.devices) }, (_, i) => `dev-${seed}-${i + 1}`);
  const push = (command: WatchlistCommand) => commands.push({ opId: `op-${seed}-${++op}`, deviceId: r.pick(devices), command });
  // 照指令維護一份簡單的清單，產生的 revision 才對得上。
  const groups: { id: string; name: string; revision: number; live: GroupLive; items: string[] }[] = [];
  let groupsRevision = 0;
  // 代號一律用模擬行情的 SIM:（自編、不存在的代號；D-002 第 7 點 C 批，pnpm check 的 codes 會查）。
  const symbol = () => `SIM:${r.pick(['A', 'B', 'Z'] as const)}${String(r.int(999) + 1).padStart(3, '0')}${r.next() < 0.1 ? 'L' : ''}`;
  const name = (i: number) => {
    if (!params.unicode) return `群組 ${i + 1}`;
    if (i === 0) return '長'.repeat(LIMITS.nameLength);
    return `${UNICODE_NAMES[i % UNICODE_NAMES.length]} ${i + 1}`;
  };
  for (let g = 0; g < params.groups; g++) {
    const id = `g${seed}x${g}`;
    push({ op: 'createGroup', groupId: id, name: name(g) });
    groups.push({ id, name: name(g), revision: 0, live: 'auto', items: [] });
    groupsRevision++;
    for (let k = 0; k < params.itemsPerGroup; k++) {
      const instrument = symbol();
      push({ op: 'add', groupId: id, instrument });
      const group = groups[g]!;
      if (!group.items.includes(instrument)) { group.items.push(instrument); group.revision++; }
    }
  }
  const notes: Record<string, string> = {};
  if (params.notes) {
    const setNote = (instrument: string, note: string) => {
      push({ op: 'setNote', instrument, note });
      if (note) notes[instrument] = note; else delete notes[instrument];
    };
    groups.forEach((group, i) => { if (group.items[0]) setNote(group.items[0], `回到 ${100 + i * 5} 再看`); });
    const first = groups[0]?.items[0];
    if (first) setNote(first, '突破前高，量要跟上');
    const second = groups[1]?.items[0];
    if (second) setNote(second, '');
    // 不在任何一組的股票（代號照格式自編，Y 開頭的 symbol() 產生不出來）
    setNote('SIM:Y001', '只寫備註、沒加進群組');
    if (params.unicode) setNote('SIM:Y002', '🚀'.repeat(NOTE_LIMITS.length));
  }
  if (params.churn) {
    for (const group of groups) {
      if (group.items.length > 2) {
        const removed = group.items[r.int(group.items.length)]!;
        push({ op: 'remove', groupId: group.id, instrument: removed });
        group.items = group.items.filter((x) => x !== removed);
        group.revision++;
        const shuffled = [...group.items].sort(() => r.next() - 0.5);
        push({ op: 'reorder', groupId: group.id, revision: group.revision, instruments: shuffled });
        group.items = shuffled;
        group.revision++;
      }
      group.name = `${group.name}（改）`;
      push({ op: 'renameGroup', groupId: group.id, revision: group.revision, name: group.name });
      group.revision++;
    }
    if (groups.length > 1) {
      const gone = groups.splice(r.int(groups.length), 1)[0]!;
      push({ op: 'deleteGroup', groupId: gone.id, revision: gone.revision });
      groupsRevision++;
      push({ op: 'reorderGroups', revision: groupsRevision, groupIds: [...groups].reverse().map((g) => g.id) });
      groups.reverse();
      groupsRevision++;
    }
  }
  if (params.live) {
    // 設即時不加群組的 revision（userdata-db.ts 的 setLive）
    const cycle: GroupLive[] = ['always', 'snapshot', 'auto'];
    groups.forEach((group, i) => {
      const live = cycle[i % cycle.length]!;
      // 設回自動的那幾組：先設成一直即時再改回來
      if (live === 'auto') push({ op: 'setLive', groupId: group.id, live: 'always' });
      push({ op: 'setLive', groupId: group.id, live });
      group.live = live;
    });
  }
  const hex = () => Array.from({ length: 32 }, () => r.int(256).toString(16).padStart(2, '0')).join('');
  return {
    commands,
    expected: { groupsRevision, groups: groups.map((g, position) => ({ id: g.id, name: g.name, position, revision: g.revision, live: g.live, items: [...g.items] })), notes },
    devices: devices.slice(0, params.devices).map((id, i) => ({
      id, label: `裝置 ${i + 1}`, keyHash: hex(), createdAt: BASE_TIME + i * 1_000_000,
      ...(i % 2 === 0 ? { lastSeenAt: BASE_TIME + 3_600_000_000 + i } : {}),
      ...(params.revoked && i === params.devices - 1 ? { revokedAt: BASE_TIME + 7_200_000_000 } : {}),
    })),
    halts: params.halt ? [{ source: 'sim', tradingDay: '2026-12-01', reason: r.next() < 0.5 ? 'rateLimited' : 'empty', haltedAt: BASE_TIME + 5 }] : [],
  };
}

/** 整個檔的內容（JSON，一行一筆）。 */
export function fixture(options: { seed: number; params: UserdataFixtureParams }): string {
  const { seed, params } = options;
  const data = generate(seed, params);
  const header = JSON.stringify({ fixture: { generator: 'apps/server/src/storage/userdata-fixtures.ts', seed, params } });
  const list = (items: readonly unknown[]) => (items.length ? `[\n${items.map((x) => JSON.stringify(x)).join(',\n')}\n]` : '[]');
  return `${header.slice(0, -1)},\n"commands":${list(data.commands)},\n"expected":{"groupsRevision":${data.expected.groupsRevision},"groups":${list(data.expected.groups)},"notes":${JSON.stringify(data.expected.notes)}},\n"devices":${list(data.devices)},\n"halts":${list(data.halts)}}\n`;
}
