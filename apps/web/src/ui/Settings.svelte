<!-- 設定頁（docs/tasks/skeleton.md 5c 第 4 點）：推播的開關與「10 秒後送一則測試通知」；
     外觀（第一批第 5 段第 3、5 點）：深淺色、主題、漲跌對調、字型字級、疏密、圓角、閃色、每個顏色，改了畫面馬上跟著變；
     旁邊的預覽（LookPreview）用範例資料畫自選股、報價、五檔與 K 線，不用切回看盤就看得到。 -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { COLOR_GROUPS, COLOR_TOKENS, contrastProblems, parseColor, TOKEN_LABELS, TOKEN_DEFAULTS, UNUSED_TOKENS } from '@istock/sdk';
  import type { ThemeToken } from '@istock/sdk';
  import { pushStatus, enablePush, sendTestPush } from '../push.ts';
  import { computeTokens, joinColor, LIMITS, splitColor, storedToken } from '../appearance.ts';
  import type { Appearance, FontChoice, Mode } from '../appearance.ts';
  import { activeTheme, appearance, dropped, onAppearance, resetTheme, setAppearance, themes } from '../theme.ts';
  import LookPreview from './LookPreview.svelte';
  import { setShowTrades, showTrades } from '../trades-pref.ts';
  import { phoneSwitchBar, setPhoneSwitchBar } from '../switch-bar-pref.ts';
  import { setTopIndex, setTopSearch, topIndex, topSearch } from '../top-prefs.ts';
  import type { Privacy } from '../privacy.ts';
  import { pageHash } from '../layout/pages.ts';
  import { shortcutLabel } from '../palette.ts';
  import { setSoundOn, soundOn, testAlertSound } from '../alert-sound.ts';

  // 手機沒有上方的導覽列（換頁用底部快捷列）：效能紀錄與關於從設定頁的最下面進去。
  // hostSupportEnds：伺服器那台主機的作業系統哪一天停止安全更新，快到或過了才有（docs/tasks/linux-host.md 3.3）。
  // privacy：遮住金額的開關；這台伺服器有帳務才給。
  // trials：還沒公開、先試用的整頁。
  let { phone = false, trials = [], privacy, hostSupportEnds }: { phone?: boolean; trials?: readonly { id: string; title: string }[]; privacy?: Privacy | undefined; hostSupportEnds?: string | undefined } = $props();

  let trades = $state(showTrades());
  let switchBar = $state(phoneSwitchBar());
  let search = $state(topSearch());
  let topIdx = $state(topIndex());
  let autoMask = $state(true);
  // 別的分頁改了也跟著變
  $effect(() => { if (!privacy) return; const p = privacy; autoMask = p.auto(); return p.onChange(() => { autoMask = p.auto(); }); });
  let sound = $state(soundOn());
  let soundNote = $state('');
  let status = $state('檢查中…');
  let message = $state('');
  let busy = $state(false);

  // 外觀：theme.ts 是唯一的來源；這裡收到變動就整份重讀（系統切深淺色、另一個分頁改的也一樣）。
  let look = $state(appearance());
  let theme = $state(activeTheme());
  let droppedCount = $state(dropped());
  const refreshLook = () => { look = appearance(); theme = activeTheme(); droppedCount = dropped(); };
  const values = $derived(computeTokens(theme, look));
  // 還沒有取色器的顏色不提醒：使用者沒有地方可以改
  const problems = $derived(contrastProblems(values).filter((p) => !UNUSED_TOKENS.includes(p.pair.text)));
  const darkThemes = themes().filter((t) => t.scheme === 'dark');
  const lightThemes = themes().filter((t) => t.scheme === 'light');
  const themePx = (t: ThemeToken) => Number.parseFloat(theme.tokens[t] ?? TOKEN_DEFAULTS[t] ?? '');
  const label = (t: ThemeToken) => TOKEN_LABELS[t] ?? t;
  const grouped = COLOR_GROUPS.flatMap((g) => g.tokens);
  const pickers = [{ title: '', tokens: COLOR_TOKENS.filter((t) => !grouped.includes(t)) }, ...COLOR_GROUPS]
    .map((g) => ({ ...g, tokens: g.tokens.filter((t) => !UNUSED_TOKENS.includes(t)) })).filter((g) => g.tokens.length);
  /** 閃色的長短（秒）：主題可能寫成 0.4s 或 400ms。 */
  const seconds = (v: string) => { const m = /^\s*(\d*\.?\d+)(m?s)\s*$/.exec(v); return m ? Number(m[1]) / (m[2] === 'ms' ? 1000 : 1) : 0; };

  onMount(() => {
    void refresh();
    return onAppearance(refreshLook);
  });

  async function refresh() { status = await pushStatus(); }
  async function enable() {
    busy = true;
    message = await enablePush();
    busy = false;
    await refresh();
  }
  async function test() {
    busy = true;
    message = await sendTestPush();
    busy = false;
  }

  async function trySound() {
    soundNote = (await testAlertSound()) ? '' : '沒有馬上出聲：等一兩秒再試一次，還是沒有就看這個網頁有沒有被靜音。';
  }

  const change = (fn: (a: Appearance) => void) => setAppearance(fn);
  const numberOf = (e: Event) => Number((e.currentTarget as HTMLInputElement).value);
  /** 改一個顏色：漲跌對調時存到對面那一個（storedToken），畫面上看到的就是改的這一個。 */
  function setColor(token: ThemeToken, hex: string, alpha: number) {
    const value = joinColor(hex, alpha);
    if (!value) return;
    const id = theme.id;
    change((a) => {
      const key = storedToken(a, token);
      a.colors[id] = { ...a.colors[id], [key]: value };
    });
  }
  const colorOf = (token: ThemeToken) => splitColor(parseColor(values[token] ?? ''));
  const scheme = (m: Mode) => change((a) => { a.mode = m; });
  const font = (key: 'fontUi' | 'fontNum', v: FontChoice) => change((a) => { a[key] = v; });
  const percent = (n: number) => `${Math.round(n * 100)}%`;
</script>

<main class="page settings">
  <h1>設定</h1>
  {#if hostSupportEnds}
    <p class="look-warn" role="status" data-testid="host-support-ends">執行 iStock 的主機，作業系統從 {hostSupportEnds} 起不再有安全更新。請在那之前安排換新的主機或系統，不然會越來越不安全。</p>
  {/if}
  <section>
    <h2>通知</h2>
    <p>狀態：<span data-testid="push-status">{status}</span></p>
    <button type="button" onclick={enable} disabled={busy}>開啟通知</button>
    <button type="button" onclick={test} disabled={busy}>10 秒後送一則測試通知</button>
    {#if message}<p role="status">{message}</p>{/if}
    <p class="hint">iPhone、iPad 要先把 iStock 加到主畫面、從主畫面打開，才收得到通知。</p>
  </section>
  {#if !phone}
    <section class="settings-sound">
      <h2>到價提示音</h2>
      <label><input type="checkbox" data-testid="alert-sound" checked={sound} onchange={(e) => { sound = e.currentTarget.checked; setSoundOn(sound); }} /> 到價時響一聲</label>
      <button type="button" data-testid="alert-sound-test" onclick={trySound}>試聽</button>
      {#if soundNote}<p role="status">{soundNote}</p>{/if}
      <p class="hint">iStock 要開著才會響（縮小也可以）；打開後要先點一下畫面，瀏覽器才准出聲。設定只存在這台裝置上。</p>
    </section>
  {/if}
  {#if privacy}
    <section class="settings-privacy">
      <h2>遮住庫存的金額</h2>
      <label><input type="checkbox" data-testid="privacy-auto" checked={autoMask} onchange={(e) => privacy.setAuto(e.currentTarget.checked)} /> 離開或重新打開 iStock 時自動遮上</label>
      <p class="hint">{phone ? '庫存右上角' : '右上角齒輪左邊'}的眼睛隨時可以遮上或打開。遮住的是股數、均價、市值和賺賠的金額；持有哪幾檔、賺賠的百分比和每檔佔多少照樣看得到，均價也能從現價和百分比算回來。設定只存在這台裝置上。</p>
    </section>
  {/if}
  <section class="settings-trades">
    <h2>逐筆</h2>
    <label><input type="checkbox" data-testid="show-trades" checked={trades} onchange={(e) => { trades = e.currentTarget.checked; setShowTrades(trades); }} /> 顯示逐筆（每一筆成交）</label>
    <p class="hint">{phone ? '開著時個股頁下層多一個「逐筆」分頁。' : '開著時左下那組分頁多一個「逐筆」。'}設定只存在這台裝置上。</p>
  </section>
  <section class="look" data-testid="appearance">
    <h2>外觀</h2>
    {#if droppedCount > 0}
      <p class="look-warn" role="status" data-testid="appearance-dropped">存著的外觀設定有 {droppedCount} 項讀不懂，已經略過，其他照用。</p>
    {/if}
    <div class="look-body">
    <div class="look-controls">
    <div class="look-grid">
      <label for="look-mode">深淺色</label>
      <select id="look-mode" data-testid="appearance-mode" value={look.mode} onchange={(e) => scheme((e.currentTarget as HTMLSelectElement).value as Mode)}>
        <option value="system">跟著系統</option>
        <option value="dark">固定深色</option>
        <option value="light">固定淺色</option>
      </select>
      <label for="look-dark">深色用的主題</label>
      <select id="look-dark" data-testid="appearance-dark" value={look.dark} onchange={(e) => change((a) => { a.dark = (e.currentTarget as HTMLSelectElement).value; })}>
        {#each darkThemes as t (t.id)}<option value={t.id}>{t.title}</option>{/each}
      </select>
      <label for="look-light">淺色用的主題</label>
      <select id="look-light" data-testid="appearance-light" value={look.light} onchange={(e) => change((a) => { a.light = (e.currentTarget as HTMLSelectElement).value; })}>
        {#each lightThemes as t (t.id)}<option value={t.id}>{t.title}</option>{/each}
      </select>
    </div>
    <p class="hint">現在用的是「<span data-testid="appearance-theme">{theme.title}</span>」。下面改的顏色只改這個主題；字級、疏密、圓角、閃色、字型與漲跌對調是這台裝置一份。設定只存在這台裝置上。</p>

    <h3>漲跌顏色</h3>
    <button type="button" data-testid="appearance-swap" aria-pressed={look.swap} onclick={() => change((a) => { a.swap = !a.swap; })}>
      {look.swap ? '現在是漲綠跌紅，按一下換回漲紅跌綠' : '現在是漲紅跌綠，按一下換成漲綠跌紅'}
    </button>

    <h3>字與間距</h3>
    <div class="look-grid">
      <label for="look-scale">整體字級</label>
      <span class="look-range"><input id="look-scale" data-testid="appearance-scale" type="range" min={LIMITS.scale.min} max={LIMITS.scale.max} step={LIMITS.scale.step} value={look.scale} oninput={(e) => { const v = numberOf(e); change((a) => { a.scale = v; }); }} /><output>{percent(look.scale)}</output></span>
      <label for="look-price">價格的字級</label>
      <span class="look-range"><input id="look-price" data-testid="appearance-price" type="range" min={LIMITS.price.min} max={LIMITS.price.max} step={LIMITS.price.step} value={look.price ?? Math.round(themePx('--fs-price') * look.scale)} oninput={(e) => { const v = numberOf(e); change((a) => { a.price = v; }); }} /><output>{look.price === undefined ? '跟著整體' : `${look.price}px`}</output>{#if look.price !== undefined}<button type="button" class="look-small" data-testid="appearance-price-follow" onclick={() => change((a) => { delete a.price; })}>跟著整體</button>{/if}</span>
      <label for="look-density">表格疏密</label>
      <span class="look-range"><input id="look-density" data-testid="appearance-density" type="range" min={LIMITS.density.min} max={LIMITS.density.max} step={LIMITS.density.step} value={look.density} oninput={(e) => { const v = numberOf(e); change((a) => { a.density = v; }); }} /><output>{look.density < 1 ? '緊' : look.density > 1 ? '鬆' : '標準'}（{percent(look.density)}）</output></span>
      <label for="look-radius">圓角</label>
      <span class="look-range"><input id="look-radius" data-testid="appearance-radius" type="range" min={LIMITS.radius.min} max={LIMITS.radius.max} step={LIMITS.radius.step} value={look.radius ?? themePx('--radius-sm')} oninput={(e) => { const v = numberOf(e); change((a) => { a.radius = v; }); }} /><output>{look.radius ?? themePx('--radius-sm')}px</output></span>
      <label for="look-flash">閃色的長短</label>
      <span class="look-range"><input id="look-flash" data-testid="appearance-flash" type="range" min={LIMITS.flash.min} max={LIMITS.flash.max} step={LIMITS.flash.step} value={look.flash ?? seconds(values['--flash-duration'])} oninput={(e) => { const v = numberOf(e); change((a) => { a.flash = v; }); }} /><output>{seconds(values['--flash-duration']) === 0 ? '不閃' : `${seconds(values['--flash-duration'])} 秒`}</output></span>
      <label for="look-font-ui">介面字型</label>
      <select id="look-font-ui" data-testid="appearance-font-ui" value={look.fontUi} onchange={(e) => font('fontUi', (e.currentTarget as HTMLSelectElement).value as FontChoice)}>
        <option value="theme">照主題</option>
        <option value="system">系統字型</option>
        <option value="mono">等寬字型</option>
      </select>
      <label for="look-font-num">數字字型</label>
      <select id="look-font-num" data-testid="appearance-font-num" value={look.fontNum} onchange={(e) => font('fontNum', (e.currentTarget as HTMLSelectElement).value as FontChoice)}>
        <option value="theme">照主題</option>
        <option value="system">和介面一樣</option>
        <option value="mono">等寬字型</option>
      </select>
    </div>

    <h3>顏色</h3>
    {#if problems.length}
      <ul class="look-warn" data-testid="appearance-contrast">
        {#each problems as p (`${p.pair.text}|${p.pair.back}|${p.pair.under ?? ''}`)}
          <li>「{label(p.pair.text)}」在「{label(p.pair.back)}」{p.pair.under ? `（疊在「${label(p.pair.under)}」上）` : ''}上的對比只有 {p.ratio.toFixed(1)}:1，低於建議的 {p.pair.line ? '3:1，線' : '4.5:1，字'}可能看不清楚。</li>
        {/each}
      </ul>
    {/if}
    {#each pickers as g (g.title)}
    {#if g.title}<h4>{g.title}</h4>{/if}
    <div class="look-colors">
      {#each g.tokens as t (t)}
        {@const c = colorOf(t)}
        <div class="look-color" data-token={t}>
          <label for={`look-c${t}`}>{label(t)}</label>
          <input id={`look-c${t}`} type="color" value={c.hex} oninput={(e) => setColor(t, (e.currentTarget as HTMLInputElement).value, c.alpha)} />
          <input type="range" min="0" max="1" step="0.05" value={c.alpha} aria-label={`${label(t)}的不透明度`} oninput={(e) => setColor(t, c.hex, numberOf(e))} />
          <output>{percent(c.alpha)}</output>
        </div>
      {/each}
    </div>
    {/each}
    <p><button type="button" data-testid="appearance-reset" onclick={resetTheme}>回到這個主題的原樣</button></p>
    </div>
    <details class="look-preview" open>
      <summary>預覽（範例資料，不是行情）</summary>
      <LookPreview flashMs={seconds(values['--flash-duration']) * 1000} />
    </details>
    </div>
  </section>
  {#if phone}
    <section class="settings-phone">
      <h2>個股頁</h2>
      <div><label><input type="checkbox" data-testid="phone-switch-bar" checked={switchBar} onchange={(e) => { switchBar = e.currentTarget.checked; setPhoneSwitchBar(switchBar); }} /> 最下面顯示換檔列（上一檔、下一檔）</label></div>
      <p class="hint">不顯示時，在股價那一塊左右滑就能換檔。設定只存在這台裝置上。</p>
    </section>
  {/if}
  {#if !phone}
    <section class="settings-top">
      <h2>頂端一行</h2>
      <label><input type="checkbox" data-testid="top-search" checked={search} onchange={(e) => { search = e.currentTarget.checked; setTopSearch(search); }} /> 顯示搜尋框</label>
      <p class="hint">不顯示時，按 {shortcutLabel()} 照樣打開搜尋。</p>
      <label><input type="checkbox" data-testid="top-index" checked={topIdx} onchange={(e) => { topIdx = e.currentTarget.checked; setTopIndex(topIdx); }} /> 顯示加權指數</label>
      <p class="hint">左上角 iStock 旁邊顯示加權指數與今天的小走勢，點了打開加權。設定只存在這台裝置上。</p>
    </section>
  {/if}
  <!-- 效能紀錄與關於從設定頁的最下面進去（手機、電腦一樣；電腦版第 2 段把上方列的連結拿掉） -->
  <section class="settings-more">
    <h2>其他</h2>
    <p><a href="#/perf">效能紀錄</a> · <a href="#/about">關於</a></p>
    {#each trials as p (p.id)}<p data-trial={p.id}><a href={pageHash(p)}>{p.title}</a>　試用中，數字還沒核對過</p>{/each}
  </section>
</main>
