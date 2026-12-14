// 兩張以上的 K 線一起看（docs/tasks/desktop-layout.md 第 5 段，〈電腦版（談定的樣子）〉〈K 線圖〉的「兩張 K 線比較」）：
// 同一頁的電腦版 K 線面板都登記在這裡；版面只負責放第二張，連動的規則全在 K 線模組（模組原子化）。
// - 同步（標題列的連結圖示）是整台裝置一份：打開時同一個週期的幾張一起縮放、拖動日期，十字線停在同一個時間，週期一起換；
//   有兩張時預設打開（使用者 2026-12-13）。只有一張時沒有同步可言，圖示也不出現。
// - 用時間對齊，不是用根數（第 4 點）：同步中、同一個週期的幾張，每張的圖上都放「大家的時間合起來」那一串；
//   自己沒有 K 棒的時間（暫停交易的日子、那一分鐘沒成交）放空的一格（Lightweight Charts 的 whitespace）。
//   這樣第 i 格在每一張都是同一個時間，縮放、拖動照格子同步就對得上，不會錯開幾根。
// - 沒有同步時每張只畫自己的 K 棒（和只有一張時一樣，不放空格）。
// 這個檔不碰 DOM（Node 的測試直接跑）。

/** 一張 K 線（index.ts 的面板）給同步的介面。 */
export interface SyncMember {
  /** 現在畫好的是哪個週期（modeKey）；還沒畫好是空字串（不跟別張對齊）。 */
  shownMode(): string;
  /** 選了哪個週期（modeKey）：剛換、資料還在路上時和 shownMode 不一樣。打開同步、加進來時別張照這個換（查核 R5-M2）。 */
  chosenMode(): string;
  /** 自己的 K 棒在圖上的時間（秒，升冪）。 */
  times(): readonly number[];
  /** 換成這一串對齊用的時間（升冪、包含自己的）；undefined 是不對齊（只畫自己的）。和上次一樣時不用重畫。 */
  setPad(pad: readonly number[] | undefined): void;
  /** 現在看到的範圍（第幾格到第幾格）；別張叫它看、還沒套上的，回那個要求；還沒有資料是 null。 */
  range(): { from: number; to: number } | null;
  /** 看這個範圍（別張拖動、縮放時）；正在捲到最新的也停下來看這一段。 */
  showRange(range: { from: number; to: number }): void;
  /** 正在捲到最新（換檔、換週期後自己開始捲，還沒捲到、使用者也沒動圖；查核 R6-M1）。 */
  toLatest(): boolean;
  /** 捲到最新（以它為準的那一張正在捲時，別張也一起捲，不拿它半路的位置）。 */
  scrollToLatest(): void;
  /** 換成這個週期（別張換了週期）；已經是就不動。 */
  follow(mode: string): void;
  /** 十字線停在這個時間（別張的游標）；undefined 收起來。 */
  crosshairAt(time: number | undefined): void;
  /** 右邊價格軸現在多寬（像素）。 */
  axisWidth(): number;
  /** 右邊價格軸至少這麼寬（0 是照自己的字）：上下並排時兩張的軸一樣寬，K 棒才上下對齊。 */
  setAxisWidth(width: number): void;
  /** 張數或同步開關變了（標題列的連結圖示、股名的換股按鈕跟著出現或藏起）。 */
  refresh(): void;
}

/** 同步開關存在哪裡（整台裝置一份）。 */
export interface SyncStore { load(): boolean; save(on: boolean): void }

export interface SyncGroup {
  join(member: SyncMember): void;
  leave(member: SyncMember): void;
  /** 登記著幾張。 */
  count(): number;
  /** 同步開著嗎（開關本身；只有一張時也照存的回）。 */
  on(): boolean;
  /** 兩張以上而且開著。 */
  active(): boolean;
  /** 從 from 那一張打開或關掉同步：打開時別張換成 from 的週期、看 from 的範圍。 */
  setOn(on: boolean, from: SyncMember): void;
  /** from 換了週期（使用者選的）：同步中別張跟著換。 */
  modeChanged(from: SyncMember, mode: string): void;
  /**
   * from 換了股票（週期沒變）：比較時看的日期留著，所以這一次以別張為準（from 原本是準的也一樣；查核 R1-S3）。
   * 接著 from 拿到資料時 dataChanged 讓它看別張的範圍。
   */
  instrumentChanged(from: SyncMember): void;
  /**
   * from 的 K 棒有增減（拿到新的一段、多了一根）：重算對齊的時間，同一個週期的幾張看以誰為準的那一張的範圍（leaderOf）；
   * 以別張為準時，那一張看的日期照時間對回新的一串（keepDates），格子增減了也不漂。
   * 以它為準的那一張正在捲到最新時不對回去，大家一起捲到最新：那時半路的位置不是使用者要看的日期（查核 R4-M2、R6-M1）。
   * from 跟著別張時回 true（from 不用再捲到最新）；from 自己就是準的，回 false（照平常捲，別張跟著它動）。
   */
  dataChanged(from: SyncMember): boolean;
  /**
   * from 看的範圍變了。byUser：使用者拖動、縮放的，別張看同一段，之後以它為準。
   * 不是使用者動的（拿到資料、捲到最新的動畫、大小變了）：以它為準的那一張就讓別張跟上，其他張改回和以它為準的那一張一樣。
   */
  moved(from: SyncMember, byUser: boolean): void;
  /** 畫好之後量一次價格軸：同步中每張的軸都放到最寬那一張的寬度；沒有同步時改回照自己的字。 */
  axes(): void;
  /** from 上的游標移到 time（undefined 是離開了）：別張的十字線停在同一個時間。 */
  crosshairMoved(from: SyncMember, time: number | undefined): void;
}

/** 幾串升冪的時間合起來（升冪、不重複）。 */
export function unionTimes(lists: readonly (readonly number[])[]): number[] {
  const all = new Set<number>();
  for (const list of lists) for (const t of list) all.add(t);
  return [...all].sort((a, b) => a - b);
}

/**
 * 對齊的時間換了一串（換股、多了一根）時，原本看的範圍在新的那一串是哪幾格：看的日期留著（查核 R3-M1）。
 * 停在最新一根（最右邊那一格看得到）的照樣停在最新；拉回去看的，最右邊那一格的時間對到新的那一串同一個時間
 * （新的那一串沒有這個時間就對到它前面最近的一格），寬度（幾格）不變。
 */
export function keepDates(range: { from: number; to: number }, before: readonly number[], after: readonly number[]): { from: number; to: number } {
  if (!before.length || !after.length) return { ...range };
  const last = before.length - 1;
  let shift: number;
  if (range.to >= last) shift = after.length - before.length;
  else {
    const i = Math.max(0, Math.round(range.to));
    const t = before[i]!;
    // 新的那一串裡時間 <= t 的最後一格
    let lo = 0, hi = after.length - 1, j = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (after[mid]! <= t) { j = mid; lo = mid + 1; } else hi = mid - 1; }
    shift = Math.max(0, j) - i;
  }
  return { from: range.from + shift, to: range.to + shift };
}

const sameRange = (a: { from: number; to: number } | null, b: { from: number; to: number } | null) =>
  !!a && !!b && Math.abs(a.from - b.from) < 1e-6 && Math.abs(a.to - b.to) < 1e-6;

export function createSyncGroup(store: SyncStore): SyncGroup {
  const members: SyncMember[] = [];
  /** 存的開關：第一次用到才讀（載入模組時不碰 localStorage，查核 R1-S5）。 */
  let saved: boolean | undefined;
  const isOn = () => (saved ??= store.load());
  /** 最後被使用者拖動的那一張：重算對齊之後，別張照它的範圍。 */
  let lead: SyncMember | undefined;
  /** 正在把範圍套到別張（套的時候別張也會說它動了，不再傳出去）。 */
  let applying = false;
  /** 每一張上次拿到的對齊時間（是哪個週期的；undefined 是只畫自己的）：換股、多了一根時把看的日期對回去。 */
  const pads = new Map<SyncMember, { mode: string; pad: readonly number[] | undefined }>();
  const setPad = (m: SyncMember, mode: string, pad: readonly number[] | undefined) => { pads.set(m, { mode, pad }); m.setPad(pad); };
  /**
   * m 現在看的範圍與對齊的時間（重算對齊之前記下來，之後 keepDates 對回去）；還沒畫好、週期對不上是 undefined。
   * m 正在捲到最新時記成 latest：它半路的位置不是使用者要看的日期（查核 R4-M2、R6-M1）。
   */
  type Snap = { member: SyncMember; latest: true } | { member: SyncMember; latest: false; range: { from: number; to: number }; pad: readonly number[] };
  const snapshot = (m: SyncMember | undefined): Snap | undefined => {
    if (!m) return undefined;
    const old = pads.get(m);
    if (!old || old.mode !== m.shownMode()) return undefined;
    if (m.toLatest()) return { member: m, latest: true };
    const range = m.range();
    if (!range) return undefined;
    return { member: m, latest: false, range, pad: old.pad ?? m.times() };
  };
  /** 照記下來的那一張看的日期，同一個週期的每一張（only：只有那一張）看新的對齊時間裡的同一段；它正在捲到最新就一起捲到最新。 */
  const restore = (snap: Snap, only = false) => {
    const m0 = snap.member;
    const mode = m0.shownMode();
    const targets = members.filter((m) => (only ? m === m0 : m.shownMode() === mode));
    applying = true;
    try {
      if (snap.latest) { for (const m of targets) m.scrollToLatest(); return; }
      const range = keepDates(snap.range, snap.pad, pads.get(m0)?.pad ?? m0.times());
      for (const m of targets) if (!sameRange(m.range(), range)) m.showRange(range);
    } finally { applying = false; }
  };

  const active = () => members.length >= 2 && isOn();
  /** 同一個週期的幾張以哪一張為準：最後被使用者拖動的那一張，沒有就是最早登記的那一張。 */
  const leaderOf = (m: SyncMember): SyncMember | undefined => {
    const mode = m.shownMode();
    if (!mode) return undefined;
    if (lead && members.includes(lead) && lead.shownMode() === mode) return lead;
    return members.find((x) => x.shownMode() === mode);
  };
  const refreshAll = () => { for (const m of members) m.refresh(); };
  /** 每一張的對齊時間：同步中、和它同一個週期的別張也在時，是大家的時間合起來；不然不對齊。 */
  const repad = () => {
    const groups = new Map<string, SyncMember[]>();
    for (const m of members) {
      const mode = active() ? m.shownMode() : '';
      if (!mode) { setPad(m, m.shownMode(), undefined); continue; }
      const g = groups.get(mode);
      if (g) g.push(m); else groups.set(mode, [m]);
    }
    for (const g of groups.values()) {
      if (g.length < 2) { setPad(g[0]!, g[0]!.shownMode(), undefined); continue; }
      const pad = unionTimes(g.map((m) => m.times()));
      for (const m of g) setPad(m, m.shownMode(), pad);
    }
  };
  /** 別張看 from 的範圍（同一個週期的才套：格子才是同一串時間）。 */
  const spread = (from: SyncMember) => {
    const range = from.range();
    if (!range || !active()) return;
    const mode = from.shownMode();
    applying = true;
    try {
      for (const m of members) if (m !== from && mode && m.shownMode() === mode && !sameRange(m.range(), range)) m.showRange(range);
    } finally { applying = false; }
  };

  return {
    join(member) {
      if (members.includes(member)) return;
      members.push(member);
      // 新加的那一張跟著已經在的第一張的週期
      if (active()) member.follow(members[0]!.chosenMode());
      repad();
      refreshAll();
    },
    leave(member) {
      const i = members.indexOf(member);
      if (i < 0) return;
      members.splice(i, 1);
      pads.delete(member);
      if (lead === member) lead = undefined;
      member.setAxisWidth(0);
      // 剩下的對齊時間少了這一張的：看的日期照時間對回去（查核 R6-S2）
      const snaps = members.map(snapshot);
      repad();
      for (const snap of snaps) {
        if (!snap) continue;
        if (!active()) restore(snap, true);
        else if (leaderOf(snap.member) === snap.member) restore(snap);
      }
      // 剩一張時那一張的價格軸改回照自己的字（查核 R1-S7）
      if (!active()) for (const m of members) m.setAxisWidth(0);
      refreshAll();
    },
    count: () => members.length,
    on: () => isOn(),
    active,
    setOn(next, from) {
      if (next === isOn()) return;
      saved = next;
      store.save(next);
      // 照選了的週期換（按的那一張剛換週期、資料還在路上時 shownMode 還是舊的；查核 R5-M2）
      if (active()) {
        lead = from;
        const mode = from.chosenMode();
        if (mode) for (const m of members) if (m !== from) m.follow(mode);
      }
      // 打開時對齊的時間從只有自己的換成大家合起來的：按的那一張看的日期照時間對回去（查核 R5-M1）
      // 關掉時每一張換回只有自己的時間：各自看的日期也照時間對回去
      const snap = active() ? snapshot(from) : undefined;
      const each = active() ? [] : members.map(snapshot);
      repad();
      if (snap) restore(snap);
      else if (active()) spread(from);
      for (const one of each) if (one) restore(one, true);
      if (!active()) for (const m of members) m.setAxisWidth(0);
      refreshAll();
    },
    modeChanged(from, mode) {
      if (!active()) return;
      lead = from;
      for (const m of members) if (m !== from) m.follow(mode);
    },
    instrumentChanged(from) {
      if (!active()) return;
      const mode = from.shownMode();
      if (lead && lead !== from && members.includes(lead) && lead.shownMode() === mode) return;
      const other = members.find((m) => m !== from && m.shownMode() === mode && m.range());
      if (other) lead = other;
    },
    dataChanged(from) {
      if (!active()) { setPad(from, from.shownMode(), undefined); return false; }
      // 以誰為準的那一張（不是 from）重算之前看的範圍、對齊的時間：重算之後照時間對回去，看的日期才不會跟著漂（查核 R3-M1）
      const before = leaderOf(from);
      const snap = before && before !== from ? snapshot(before) : undefined;
      repad();
      const leader = leaderOf(from);
      // 以它為準的那一張還沒有範圍（藏在別的分頁後面、還沒有 K 棒）：照平常捲（查核 R1-S4）
      if (!leader || !leader.range()) return false;
      if (snap && leader === before) { restore(snap); return true; }
      spread(leader);
      return leader !== from;
    },
    moved(from, byUser) {
      if (applying || !active()) return;
      if (byUser) { lead = from; spread(from); return; }
      const leader = leaderOf(from);
      if (!leader) return;
      if (leader === from) { spread(from); return; }
      const range = leader.range();
      if (!range || sameRange(from.range(), range)) return;
      applying = true;
      try { from.showRange(range); } finally { applying = false; }
    },
    axes() {
      // 只會越來越寬（量到的是已經放寬的寬度）；關掉同步或剩一張時改回照自己的字
      const width = active() ? Math.max(0, ...members.map((m) => m.axisWidth())) : 0;
      for (const m of members) m.setAxisWidth(width);
    },
    crosshairMoved(from, time) {
      if (!active()) return;
      const mode = from.shownMode();
      for (const m of members) if (m !== from && m.shownMode() === mode) m.crosshairAt(time);
    },
  };
}
