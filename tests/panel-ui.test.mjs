// 控制面板連過主機之後的畫面與按鈕（tools/panel-host/ui.mjs、ui-pages.mjs）：每種狀態說什麼、按了做什麼、什麼要先確認。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOOKS, CODE, fakeUi, HOST, LISTS, NOW, scenes } from './panel-scenes.mjs';

const no = (code, error, more) => ({ ok: false, code, error, ...more });
const OFF = { ...HOST, want: 'off', server: 'off' };
const STANDBY = { ...HOST, want: 'standby', server: 'off' };
const AWAY = { host: null, error: { code: 'unreachable', text: '連不到主機' } };
/** 一頁上所有的鈕：[字, act]。 */
const buttons = (blocks) => blocks.flatMap((block) => (block.act ? [[block.text, block.act]] : block.button ? [[block.button.text, block.button.act]] : []));
const words = (value) => JSON.stringify(value);

test('沒連接過主機：只有「連接主機」一項，主畫面維持原本的', async () => {
  const { view, press } = fakeUi({ paired: false });
  assert.deepEqual(view(), { paired: false });
  assert.deepEqual(buttons((await press('open', { page: 'more' })).page.blocks), [['連接', 'open']]);
});

test('打開時先停在正在用的那一台，都沒開停在主機；圓點與小字說得出另一頁怎麼了', () => {
  const tags = (change) => { const { first, tabs, tray } = fakeUi(change).view(); return [first, tabs.host.dot, tabs.host.tag, tabs.pc.dot, tabs.pc.tag, tray.key]; };
  assert.deepEqual(tags({}), ['host', 'green', '開著', '', '備援', 'on']);
  assert.deepEqual(tags({ pc: 'running', holder: 'pc', host: STANDBY }), ['pc', 'gold', '待命', 'green', '開著', 'on']);
  assert.deepEqual(tags({ host: OFF }), ['host', '', '關著', '', '備援', 'off']);
  assert.deepEqual(tags({ ...AWAY, pc: 'running' }), ['pc', 'red', '連不到', 'green', '開著', 'on']);
  assert.deepEqual(tags({ host: { ...HOST, failed: 'abc1234' } }).slice(1, 3), ['red', '更新失敗']);
  assert.deepEqual(tags({ host: { ...HOST, problem: '資料還原不了' } }).slice(1, 3), ['red', '要處理']);
  assert.deepEqual(tags({ host: { ...HOST, updating: '下載 abc1234' } }).slice(1, 3), ['gold', '更新中']);
  assert.deepEqual(tags({ pc: 'missing' }).slice(3, 5), ['red', '沒有裝']);
  // 一打開、還沒看過兩邊時不說停在哪一頁：說了就定了，正在用這台電腦的人會停錯頁。
  const early = { pc: 'unknown', host: null, error: null };
  assert.equal(tags(early)[0], null);
  assert.deepEqual([tags({ ...early, pc: 'running' })[0], tags({ ...early, pc: 'off' })[0], tags({ ...AWAY, pc: 'unknown' })[0], tags({ pc: 'unknown' })[0]], ['pc', 'host', 'host', 'host']);
});

test('每一頁的大開關只做這一頁的事；在關著的那一頁按是「換過來」，先說會停掉另一台、要換網址，不會直接開第二台', async () => {
  const power = (change, side) => fakeUi(change).view().tabs[side].power?.act;
  const ON_PC = { pc: 'running', holder: 'pc', host: STANDBY };
  assert.deepEqual([power({}, 'host'), power({}, 'pc')], ['stop-host', 'take-over']);
  assert.deepEqual([power(ON_PC, 'host'), power(ON_PC, 'pc')], ['ask-hand-back', 'ask-stop-pc']);
  assert.deepEqual([power({ host: OFF }, 'host'), power({ host: STANDBY }, 'host')], ['start-host', 'start-host']);
  assert.equal(power({ host: STANDBY, holder: 'pc' }, 'host'), undefined, '電腦的比較新：只有「放進主機」與「比較」');
  assert.equal(power({ host: STANDBY, holder: 'pc' }, 'pc'), 'start-pc');
  for (const pc of ['starting', 'stopping', 'unknown', 'missing']) assert.equal(power({ pc }, 'pc'), undefined, pc);
  for (const server of ['starting', 'stopping']) assert.equal(power({ host: { ...HOST, server } }, 'host'), undefined, server);
  assert.deepEqual([power({ trial: true, host: { ...HOST, source: 'sim' } }, 'pc'), power({ trial: true, pc: 'running' }, 'host')], ['start-pc', 'stop-host'], '試跑：各開各的');

  // 問過才做。
  for (const [act, change, title, next, also] of [['take-over', {}, '換到這台電腦', 'take-over-now', /主機會先停下來/], ['ask-hand-back', ON_PC, '換回主機', 'hand-back', /這台電腦會先關掉/], ['stop-host', {}, '關掉主機', 'stop-host-now', /連不上/], ['ask-stop-pc', ON_PC, '關掉這台電腦的', 'stop-pc', /連不上/]]) {
    const { press, asked } = fakeUi(change);
    const { page } = await press(act);
    assert.equal(page.title, title);
    assert.match(words(page), also);
    assert.ok(buttons(page.blocks).some(([, name]) => name === next) && buttons(page.blocks).some(([, name]) => name === 'close'));
    assert.ok(asked.every(([name]) => name === 'look'), `${act} 還沒確認就做了 ${words(asked)}`);
  }
  for (const act of ['take-over', 'ask-hand-back']) assert.match(words((await fakeUi(ON_PC).press(act)).page), /網址/);
});

test('每一種狀態：大字、小字、開關的樣子、圓點與小標、中間的鈕、更新能不能按', () => {
  const host = (change) => ({ host: { ...HOST, ...change } });
  const table = [
    // [哪一頁, 狀態, 大字, 小字裡有, 開關的樣子, 圓點, 小標, 中間的鈕, 更新]
    ['host', {}, '主機開著', /按中間的鈕關閉/, 'On', 'green', '開著', 'stop-host', true],
    ['host', host({ server: 'starting' }), '主機啟動中', /^$/, 'Busy', 'gold', '啟動中', undefined, true],
    ['host', host({ server: 'stopping' }), '主機關閉中', /^$/, 'Busy', 'gold', '關閉中', undefined, true],
    ['host', host({ server: 'waiting' }), '主機等一下再開', /會自己再試/, 'Busy', 'gold', '等待中', 'stop-host', true],
    ['host', host({ server: 'off', hold: 'clock' }), '主機等一下再開', /時鐘還沒校正好/, 'Busy', 'gold', '等待中', undefined, true],
    ['host', host({ server: 'off', hold: 'boot' }), '主機等一下再開', /剛開機/, 'Busy', 'gold', '等待中', undefined, true],
    ['host', host({ ...OFF, hold: 'clock' }), '主機關著', /按中間的鈕開始/, 'Off', '', '關著', 'start-host', true],
    ['host', host(STANDBY), '主機待命中', /^按中間的鈕開始$/, 'Wait', 'gold', '待命', 'start-host', true],
    ['host', { ...host(STANDBY), pc: 'running', holder: 'pc' }, '主機待命中', /現在用的是這台電腦/, 'Wait', 'gold', '待命', 'ask-hand-back', true],
    ['host', { ...host(STANDBY), holder: 'pc' }, '主機待命中', /先放進主機，主機才會開/, 'Wait', 'gold', '待命', undefined, true],
    ['host', { ...host(OFF), pc: 'running', holder: 'pc' }, '主機關著', /現在用的是這台電腦/, 'Off', '', '關著', 'ask-hand-back', true],
    ['host', { ...host(OFF), holder: 'pc' }, '主機關著', /先放進主機，主機才會開/, 'Off', '', '關著', undefined, true],
    ['host', { ...host(STANDBY), holder: 'pc', pc: 'missing' }, '主機待命中', /^$/, 'Wait', 'gold', '待命', undefined, true],
    ['host', host({ ...STANDBY, inUse: true }), '主機待命中', /另一台電腦正在用/, 'Wait', 'gold', '待命', undefined, true],
    ['host', { ...host({ ...STANDBY, inUse: true }), trial: true }, '主機待命中', /按中間的鈕開始/, 'Wait', 'gold', '待命', 'start-host', true],
    ['host', { ...host(OFF), pc: 'running', trial: true }, '主機關著', /^按中間的鈕開始$/, 'Off', '', '關著', 'start-host', true],
    ['host', { ...host(OFF), holder: 'pc', trial: true }, '主機關著', /^按中間的鈕開始$/, 'Off', '', '關著', 'start-host', true],
    ['host', host({ ready: false }), '主機還在準備', /好幾分鐘/, 'Busy', 'gold', '準備中', undefined, false],
    ['host', host({ updating: '下載 abc' }), '正在更新主機', /行情照常/, 'Busy', 'gold', '更新中', undefined, false],
    ['host', host({ updating: '換成 abc' }), '正在更新主機', /^$/, 'Busy', 'gold', '更新中', undefined, false],
    ['host', host({ updating: '還原 abc' }), '正在更新主機', /^還原 abc$/, 'Busy', 'gold', '更新中', undefined, false],
    ['host', host({ unproven: true }), '正在更新主機', /^$/, 'Busy', 'gold', '更新中', 'stop-host', false],
    ['host', { host: null }, '正在連主機', /^$/, 'Off', '', '', undefined, false],
    ['host', AWAY, '連不到主機', /沒電/, 'Missing', 'red', '連不到', undefined, false],
    ['pc', {}, '這台電腦關著，當備援', /換過來/, 'Off', '', '備援', 'take-over', true],
    ['pc', AWAY, '這台電腦關著，當備援', /最近的備份接手/, 'Off', '', '備援', 'take-over', true],
    ['pc', { holder: 'pc' }, '這台電腦關著', /最新的資料在這一台/, 'Off', '', '關著', 'start-pc', true],
    ['pc', { trial: true }, '這台電腦關著', /^按中間的鈕開始$/, 'Off', '', '關著', 'start-pc', true],
    ['pc', { pc: 'running' }, '這台電腦開著', /手機要開這台電腦的網址/, 'On', 'green', '開著', 'ask-stop-pc', true],
    ['pc', { pc: 'starting' }, '這台電腦啟動中', /^$/, 'Busy', 'gold', '啟動中', undefined, true],
    ['pc', { pc: 'stopping' }, '這台電腦關閉中', /^$/, 'Busy', 'gold', '關閉中', undefined, true],
    ['pc', { pc: 'unknown' }, '正在看這台電腦', /^$/, 'Busy', 'gold', '', undefined, true],
    ['pc', { pc: 'missing' }, '找不到 iStock 的服務', /第 11 步/, 'Missing', 'red', '沒有裝', undefined, false],
    ['pc', { doing: 'stop-pc', pc: 'stopping' }, '正在關這台電腦的', /^$/, 'Busy', 'gold', '處理中', undefined, false],
    ['host', { doing: 'stop-pc' }, '主機開著', /./, 'On', 'green', '開著', 'stop-host', false],
    ['host', { doing: 'take-over', step: 'put' }, '正在換到這台電腦', /大約 1 分鐘/, 'Busy', 'gold', '處理中', undefined, false],
    ['pc', { doing: 'start-host' }, '這台電腦關著，當備援', /./, 'Off', '', '備援', 'take-over', false],
  ];
  for (const [side, change, big, hint, look, dot, tag, act, update] of table) {
    const tab = fakeUi(change).view().tabs[side];
    assert.deepEqual([tab.big, tab.look, tab.dot, tab.tag, tab.power?.act, tab.update], [big, look, dot, tag, act, update], words(change));
    assert.match(tab.hint, hint, big);
  }
  // 要處理的事蓋過平常的圓點，不管主機那時候在做什麼。
  for (const change of [{}, { server: 'starting' }, { server: 'stopping' }, { server: 'waiting' }, { server: 'off', hold: 'clock' }, OFF, STANDBY, { ...STANDBY, inUse: true }, { ready: false }]) {
    for (const rest of [{}, { holder: 'pc' }, { holder: 'pc', pc: 'missing' }, { pc: 'running', holder: 'pc' }]) {
      const tab = fakeUi({ ...rest, host: { ...HOST, ...change, problem: '資料還原不了' } }).view().tabs.host;
      assert.deepEqual([tab.dot, tab.tag, tab.blocks.some((one) => one.text === '資料還原不了')], ['red', '要處理', true], words([change, rest]));
    }
  }
  const pairs = (change) => { const { canPair } = fakeUi(change).view(); return [canPair.host, canPair.pc]; };
  assert.deepEqual([pairs({}), pairs({ pc: 'running', host: STANDBY }), pairs(AWAY)], [[true, false], [false, true], [false, false]]);
  assert.deepEqual([fakeUi().view().tray, fakeUi({ pc: 'starting' }).view().tray], [{ key: 'on', text: '主機開著', side: 'host', power: '關掉主機' }, { key: 'busy', text: '這台電腦啟動中', side: 'pc', power: null }]);
});

test('主畫面上多出來的鈕：換回主機、放進主機、比較、最近的備份，用不到的時候不放', () => {
  const on = (change, side) => buttons(fakeUi(change).view().tabs[side].blocks);
  assert.deepEqual(on({ pc: 'running', holder: 'pc', host: STANDBY }, 'pc'), [['換回主機', 'ask-hand-back']]);
  assert.deepEqual([on({ pc: 'running', trial: true }, 'pc'), on({ pc: 'running', ...AWAY }, 'pc')], [[], []]);
  assert.deepEqual(on({ holder: 'pc', host: STANDBY }, 'host'), [['放進主機並開始', 'hand-back'], ['先比較兩邊，再決定', 'compare']]);
  assert.deepEqual([on({ ...AWAY, trial: true }, 'host'), on({ holder: 'pc', host: OFF, trial: true }, 'host')], [[['再試一次', 'look']], []], '試跑時各開各的');
  const gone = fakeUi({ holder: 'pc', pc: 'missing', host: STANDBY }).view().tabs.host.blocks;
  assert.deepEqual([buttons(gone), gone.find((one) => one.kind === 'code').text], [[], './istock use-this-data'], '電腦拿不出來時，放進主機、比較都做不到');
  const small = (change) => fakeUi(change).view().tabs.host.blocks.filter((one) => one.kind === 'small').map((one) => one.text);
  assert.deepEqual(small(AWAY), ['最近的備份：今天 08:12']);
  assert.deepEqual(small({ ...AWAY, backup: { at: null, late: false } }), []);
  assert.deepEqual(small({ ...AWAY, trial: true }), ['主機還在用模擬行情試跑：\n兩台各開各的，還不能換來換去。']);
  const steps = (step) => fakeUi({ doing: 'hand-back', step }).view().tabs.host.blocks[0].items.map((one) => one.text);
  assert.deepEqual([steps('stop-pc').length, steps('pack').length], [4, 5], '只有真的要先備份主機時才列那一步');
});

test('換過來、換回：先回主畫面看步驟；做好了說要開哪一台，沒做成說原因，兩邊都關著另外講', async () => {
  const a = fakeUi({}, { 'take-over': { ok: true, result: { generation: 4 } } });
  assert.deepEqual(await a.press('take-over-now', { checks: {} }), { page: null, side: 'pc' });
  assert.deepEqual([a.events, a.asked], [[{ page: null, side: 'pc' }], [['take-over', { choice: undefined, sure: false }]]]);
  assert.match(words(a.view().tabs.pc.blocks), /換好了，現在用這台電腦.*改開這台電腦的網址/);
  assert.deepEqual(buttons(a.view().tabs.pc.blocks), [['知道了', 'dismiss']]);
  await a.press('dismiss');
  assert.deepEqual(a.view().tabs.pc.blocks, []);
  const b = fakeUi({ host: STANDBY }, { 'take-over': no('failed', '磁碟滿了。現在兩邊可能都關著', { bothOff: true }), 'hand-back': no('unreachable', '連不到主機') });
  await b.press('take-over-now');
  assert.match(words(b.view().tabs.pc.blocks), /沒有做成，兩邊可能都關著.*磁碟滿了/);
  await b.press('hand-back');
  assert.deepEqual([b.view().tabs.pc.blocks, b.view().tabs.host.blocks[0].text], [[], '連不到主機'], '只留最後一件的');
  const c = fakeUi({}, { 'take-over': { ok: true, result: { generation: 1, kept: false } } });
  await c.press('take-over-now');
  assert.match(words(c.view().tabs.pc.blocks), /備份沒有存好/);
  const d = fakeUi({}, { 'take-over': no('failed', '第一次沒做成'), 'hand-back': { ok: true, result: {} } });
  await d.press('take-over-now');
  await d.press('hand-back');
  assert.deepEqual([d.view().tabs.pc.blocks, d.view().tabs.host.blocks.length], [[], 1]);
  assert.match(words(d.view().tabs.host.blocks), /改回開主機的網址/);
  // 開始做了就回主畫面，上一件的結果也收掉。
  let during;
  const e = fakeUi({}, { 'take-over': () => { during = e.view().tabs.host.blocks; return no('failed', 'x'); } });
  await e.press('hand-back');
  assert.equal(e.view().tabs.host.blocks.length, 1);
  await e.press('take-over-now');
  assert.deepEqual(during, []);
  // 下一件做成了，上一件沒做成的就不再說。
  const f = fakeUi({}, { 'stop-host': no('failed', '沒有回應') });
  await f.press('stop-host-now');
  assert.equal(f.view().tabs.host.blocks.length, 1);
  await f.press('start-host');
  assert.deepEqual(f.view().tabs.host.blocks, []);
  // 換過來時電腦沒開好，再按一次開好了：紅字收掉，而且馬上重畫。
  let drawn = 0;
  const g = fakeUi({ holder: 'pc', host: STANDBY }, { 'take-over': no('not-started', '沒有開好', { bothOff: true }) }, { changed: () => { drawn++; } });
  await g.press('take-over-now');
  assert.match(words(g.view().tabs.pc.blocks), /兩邊可能都關著/);
  const before = drawn;
  await g.press('start-pc');
  assert.deepEqual([g.view().tabs.pc.blocks, drawn - before], [[], 2]);
  // 說過兩邊都關著，之後看到有一邊開著：那一句收掉，原因留著。
  for (const [change, still] of [[{ host: HOST }, false], [{ host: STANDBY, pc: 'running' }, false], [{ host: STANDBY, pc: 'starting' }, false], [{ host: STANDBY }, true], [AWAY, true]]) {
    const slow = fakeUi({ host: STANDBY }, { 'take-over': no('not-started', '沒有開好。現在兩邊可能都關著', { bothOff: true }) });
    await slow.press('take-over-now');
    slow.set(change);
    const [card] = slow.view().tabs.pc.blocks;
    assert.deepEqual([card.title, card.text], still ? ['沒有做成，兩邊可能都關著', '沒有開好。現在兩邊可能都關著'] : ['沒有做成', '沒有開好'], words(change));
  }
  for (const [act, side] of [['stop-host-now', 'host'], ['stop-pc', 'pc'], ['start-pc', 'pc']]) { const one = fakeUi(); await one.press(act); assert.deepEqual(one.events, [{ page: null, side }], act); }
  // 正在做的時候兩頁都看得到做到哪。
  const { tabs, tray } = fakeUi({ doing: 'take-over', step: 'put' }).view();
  assert.deepEqual(tabs.host.blocks[0].items.map((one) => one.state), ['ok', 'ok', 'now', '']);
  assert.deepEqual([tabs.pc.big, tabs.host.power, tabs.pc.power, tray.key], ['正在換到這台電腦', undefined, undefined, 'busy']);
});

test('兩邊都改過：並排給他選，不一樣的標出來；選了照選的做；一邊沒有資料就不能選那一邊', async () => {
  const info = { changedAt: NOW, instruments: 41, groups: 5, drawings: 18, alerts: 7, notes: 12 };
  const both = no('both-changed', '兩邊都改過', { compare: { host: info, pc: { ...info, instruments: 43 } } });
  for (const [act, name, next] of [['take-over-now', 'take-over', 'take-over-now'], ['hand-back', 'hand-back', 'hand-back']]) {
    const { press } = fakeUi({}, { [name]: both });
    const { page } = await press(act);
    assert.deepEqual(page.blocks.find((one) => one.kind === 'table').rows.filter((row) => row.differs).map((row) => [row.label, ...row.cells]), [['自選股', '41 檔', '43 檔']]);
    assert.deepEqual(page.blocks.filter((one) => one.args?.choice).map((one) => [one.text, one.act, one.args.choice]), [['留主機的', next, 'host'], ['留這台電腦的', next, 'pc']]);
    assert.match(words(page), /沒留的那一份會先備份/);
    assert.doesNotMatch(words(page), /都關著/);
  }
  // 沒勾過「確定」的，選擇頁不能替他說：選之前主機連不到的話要回去問。
  for (const args of [undefined, { checks: {} }, { checks: { sure: false } }]) {
    const { page } = await fakeUi({}, { 'take-over': both }).press('take-over-now', args);
    for (const one of page.blocks.filter((block) => block.args)) assert.deepEqual(Object.keys(one.args), ['choice'], words(args));
  }
  // 選的帶得到底：留哪一份、連不到主機時勾過的「確定」。
  const away = fakeUi(AWAY, { 'take-over': (args) => (args.choice ? { ok: true, result: {} } : both) });
  const picks = (await away.press('take-over-now', { checks: { sure: true } })).page.blocks.filter((one) => one.args?.choice);
  assert.deepEqual(await away.press('take-over-now', { ...picks[1].args, inputs: {}, checks: {} }), { page: null, side: 'pc' });
  assert.deepEqual(away.asked.at(-1), ['take-over', { choice: 'pc', sure: true }]);
  const plain = fakeUi({}, { compare: { ok: true, result: { host: info, pc: info } } });
  for (const one of (await plain.press('compare')).page.blocks.filter((block) => block.args?.choice)) {
    await plain.press(one.act, { ...one.args, checks: {} });
    assert.deepEqual(plain.asked.at(-1), ['hand-back', { choice: one.args.choice }]);
  }
  await plain.press('take-over-now', { choice: 'host', checks: {} });
  assert.deepEqual(plain.asked.at(-1), ['take-over', { choice: 'host', sure: false }], '沒說過確定的不替他說');
  // 原本開著的又開不回去：選的那一頁先說，按了取消主畫面也看得到。
  for (const [act, name, side] of [['take-over-now', 'take-over', 'pc'], ['hand-back', 'hand-back', 'host']]) {
    const off = fakeUi({ host: STANDBY }, { [name]: { ...both, bothOff: true } });
    const { page } = await off.press(act);
    assert.deepEqual([page.blocks[0].tone, page.blocks[0].title], ['red', '現在兩邊可能都關著']);
    assert.match(words(off.view().tabs[side].blocks), /沒有做成，兩邊可能都關著/);
  }
  const { press } = fakeUi({}, { compare: { ok: true, result: { host: null, pc: info } } });
  assert.deepEqual((await press('compare')).page.blocks.filter((one) => one.args?.choice).map((one) => one.args.choice), ['pc']);
  const failed = fakeUi({}, { compare: no('declined', '沒有做') });
  assert.deepEqual(await failed.press('compare'), { page: null, side: 'host' });
  assert.match(words(failed.view().tabs.host.blocks), /沒有做/);
});

test('連不到主機：說可能的原因與多久前還連得上；先用這台電腦要勾「確定沒有在跑」，沒有備份也說清楚', async () => {
  const { view } = fakeUi(AWAY);
  assert.deepEqual(buttons(view().tabs.host.blocks), [['先用這台電腦', 'take-over'], ['再試一次', 'look']]);
  assert.match(view().tabs.host.hint, /最後連上 今天 16:20\n.*沒電/);
  for (const code of ['bad-key', 'key-lost', 'wrong-host']) assert.equal(buttons(fakeUi({ host: null, error: { code, text: '不認得' } }).view().tabs.host.blocks)[0][0], '重新連接', code);
  assert.match(fakeUi({ host: null, error: { code: 'bad-cert', text: '主機的憑證不對' } }).view().tabs.host.hint, /憑證不對/);
  assert.equal(buttons(fakeUi({ ...AWAY, pc: 'running' }).view().tabs.host.blocks)[0][0], '再試一次', '這台已經在用了');
  for (const [backup, title] of [[{ at: NOW, from: 'host', info: { instruments: 43, groups: 5, drawings: 18, alerts: 7 } }, '用備份接手'], [null, '沒有備份']]) {
    const { press, asked } = fakeUi(AWAY, { 'take-over': no('unreachable', '連不到主機', { backup }) });
    const { page } = await press('take-over');
    assert.equal(page.title, title);
    assert.equal(page.blocks.find((one) => one.act === 'take-over-now').needs, 'sure');
    await press('take-over-now', { checks: { sure: true } });
    assert.deepEqual(asked.at(-1), ['take-over', { choice: undefined, sure: true }]);
  }
  const pc = fakeUi({ ...AWAY, holder: 'pc' }, { 'start-pc': (args) => (args.sure ? { ok: true, result: {} } : no('unreachable', '連不到主機')) });
  assert.equal((await pc.press('start-pc')).page.blocks.find((one) => one.act === 'start-pc').needs, 'sure');
  assert.deepEqual(await pc.press('start-pc', { checks: { sure: true } }), { page: null, side: 'pc' });
  // 連得到、或試跑時的失敗不是在問這個。
  for (const change of [{ holder: 'pc' }, { ...AWAY, trial: true }]) {
    const other = fakeUi(change, { 'start-pc': no('not-started', '沒有開好') });
    assert.deepEqual(await other.press('start-pc'), { page: null, side: 'pc' });
    assert.match(words(other.view().tabs.pc.blocks), /沒有開好/);
  }
  const from = async (which) => words((await fakeUi(AWAY, { 'take-over': no('unreachable', 'x', { backup: { at: NOW, from: which, info: {} } }) }).press('take-over')).page);
  assert.match(await from('host'), /之後在主機改的不會在裡面/);
  assert.match(await from('pc'), /這台電腦上次用的/);
});

test('換成新版的那一下連不到：說正在更新、不叫人先用這台電腦；太久、或本來就沒在更新的照樣說連不到', () => {
  const run = (host, { minutes = 1, error = AWAY.error, change = {} } = {}) => {
    let now = NOW;
    const ui = fakeUi({ host: { ...HOST, ...host }, ...change }, {}, { now: () => now });
    ui.view();
    ui.set({ host: null, error });
    now += minutes * 60_000;
    return ui.view().tabs;
  };
  const { host, pc } = run({ updating: '換成 abc' });
  assert.deepEqual([host.big, host.look, host.dot, host.tag, host.blocks, host.update], ['正在更新主機', 'Busy', 'gold', '更新中', [], false]);
  assert.match(host.hint, /斷一兩分鐘是正常的/);
  assert.match(pc.hint, /正在換成新版/);
  assert.equal(run({ unproven: true }).host.big, '正在更新主機');
  assert.equal(run({ updating: '換成 abc' }, { error: { code: 'not-ready', text: '主機的 iStock 還沒開好：等一下再試' } }).host.big, '正在更新主機', '換版時回的是 502');
  for (const [name, tabs] of Object.entries({
    太久: run({ updating: '換成 abc' }, { minutes: 6 }), 沒在更新: run({}), 關掉的那一版: run({ ...OFF, unproven: true }), 別的錯: run({ updating: '換成 abc' }, { error: { code: 'bad-key', text: '不認得' } }),
  })) assert.equal(tabs.host.big, '連不到主機', name);
  // 更新完又連上過，之後連不到就是真的連不到。
  const ui = fakeUi({ host: { ...HOST, updating: '換成 abc' } });
  ui.view(); ui.set({ host: HOST }); ui.view(); ui.set(AWAY);
  assert.equal(ui.view().tabs.host.big, '連不到主機');
});

test('更新只管主機；盤中先問；沒成功的看過就不再提，下一次又失敗才再提；做到哪、還要多久說得出來', async () => {
  const { press, asked } = fakeUi({}, { update: (args) => (args.anytime ? { ok: true, result: null } : no('market-open', '現在是盤中')) });
  const { page } = await press('update');
  assert.deepEqual(buttons(page.blocks), [['收盤後我再按', 'close'], ['現在就更新', 'update']]);
  await press('update', { anytime: true });
  assert.deepEqual(asked.map(([, args]) => args.anytime), [false, true]);
  const failed = fakeUi({ host: { ...HOST, failed: 'abc1234', failedWhy: '太久沒有回應' } });
  assert.match(words(failed.view().tabs.host.blocks), /已經換回上一版.*太久沒有回應/);
  await failed.press('ack', failed.view().tabs.host.blocks[0].button.args);
  assert.deepEqual([failed.view().tabs.host.blocks, failed.view().tabs.host.dot], [[], 'green']);
  failed.set({ host: { ...HOST, failed: 'def5678' } });
  assert.equal(failed.view().tabs.host.dot, 'red');
  assert.match(words(fakeUi({ host: { ...HOST, lastUpdate: { at: NOW, error: '下載不了' } } }).view().tabs.host.blocks), /還是原來的版本.*下載不了/);
  const step = (host) => fakeUi({ host: { ...HOST, ...host } }).view().tabs.host.blocks[0].items.findIndex((one) => one.state === 'now');
  assert.deepEqual(['下載 abc', '安裝 abc', '換成 abc'].map((updating) => step({ updating })).concat(step({ unproven: true })), [0, 1, 2, 3]);
  // 還沒確認的那一版也關得掉、關了開得回來；真的在換的時候不能按。
  const power = (host) => { const { power: one, big } = fakeUi({ host: { ...HOST, ...host } }).view().tabs.host; return [big, one?.act]; };
  assert.deepEqual([power({ unproven: true }), power({ ...OFF, unproven: true }), power({ unproven: true, updating: '換成 abc' })], [['正在更新主機', 'stop-host'], ['主機關著', 'start-host'], ['正在更新主機', undefined]]);
  assert.match(fakeUi({ host: { ...HOST, lastUpdate: { at: NOW - 60_000, to: null } } }).view().tabs.host.hint, /已經是最新版/);
  assert.equal(fakeUi({ host: { ...HOST, updating: '安裝 abc' } }).view().tabs.host.update, false);
  assert.deepEqual(buttons(fakeUi({ versions: 'pc-old' }).view().tabs.host.blocks), [['更新電腦', 'local:update']]);
  const newer = (host) => buttons(fakeUi({ versions: 'host-old', host: { ...HOST, ...host } }).view().tabs.host.blocks);
  assert.deepEqual([newer({}), newer({ updating: '下載 abc' })], [[['更新主機', 'update']], []]);
});

test('關掉之前：說提醒也不會響，盤中另外說；連不到主機時不說能換回', async () => {
  const noon = new Date('2026-12-08T02:00:00Z').getTime();
  for (const [act, change] of [['stop-host', {}], ['ask-stop-pc', { pc: 'running', holder: 'pc', host: STANDBY }]]) {
    for (const [now, open] of [[noon, true], [noon + 10 * 3_600_000, false]]) {
      const said = words((await fakeUi(change, {}, { now: () => now }).press(act)).page);
      assert.match(said, /到價提醒也不會響/);
      assert.equal(/現在是盤中/.test(said), open, act);
    }
  }
  const stop = async (change) => { const { page } = await fakeUi({ pc: 'running', ...change }).press('ask-stop-pc'); return [buttons(page.blocks).map(([, act]) => act), /主機不會自己開/.test(words(page))]; };
  assert.deepEqual(await stop({ host: STANDBY }), [['stop-pc', 'hand-back', 'close'], true]);
  for (const change of [AWAY, { trial: true }]) assert.deepEqual(await stop(change), [['stop-pc', 'close'], false], words(change));
});

test('金鑰：沒准許不能填，鎖沒開時叫他作廢、不叫他再准許，驗過才有帳務；面板上沒有打開的鈕；送出去就清掉', async () => {
  const page = async (keyGate) => (await fakeUi({ host: { ...HOST, keyGate } }).press('open', { page: 'keys' })).page;
  const closed = await page({ kind: 'closed' });
  assert.ok(closed.blocks.filter((one) => one.kind === 'input' || one.act).every((one) => one.disabled));
  assert.match(words(closed), /\.\/istock keys allow/);
  const unlocked = await page({ kind: 'closed', unlocked: true });
  assert.match(words(unlocked), /作廢/);
  assert.doesNotMatch(words(unlocked), /keys allow/);
  assert.deepEqual(buttons(unlocked.blocks), []);
  const trial = await page({ kind: 'trial', until: NOW + 52 * 60_000 });
  assert.match(words(trial), /還有 52 分鐘/);
  const groups = (one) => [...new Set(one.blocks.map((block) => block.group).filter(Boolean))];
  assert.deepEqual([groups(trial), groups(await page({ kind: 'open' }))], [['quotes'], ['quotes', 'accounting']]);
  for (const kind of [closed, unlocked, trial]) assert.ok(kind.blocks.filter((one) => one.kind === 'input').every((one) => one.secret));
  for (const one of [trial, await page({ kind: 'open' })]) assert.deepEqual(buttons(one.blocks)[0], ['現在關上', 'keys-close']);

  const { press, asked } = fakeUi({ host: { ...HOST, keyGate: { kind: 'open' } } });
  assert.equal((await press('save-keys', { kind: 'quotes', inputs: { api: 'FAKE-A', secret: ' ' } })).note, '兩格都要填');
  assert.equal((await press('save-keys', { kind: 'other', inputs: { api: 'FAKE-A', secret: 'FAKE-B' } })).note, '兩格都要填');
  const saved = await press('save-keys', { kind: 'accounting', inputs: { api: ' FAKE-A ', secret: 'FAKE-B' } });
  assert.deepEqual(asked, [['set-secret', { name: 'sinopac-accounting.api-key', value: 'FAKE-A' }], ['set-secret', { name: 'sinopac-accounting.secret-key', value: 'FAKE-B' }]]); // leak-ok: 保管處裡的名稱與自編的值
  assert.doesNotMatch(words(saved), /FAKE/, '不送回畫面');
  const half = await fakeUi({}, { 'set-secret': ({ name }) => (name.endsWith('.api-key') ? { ok: true, result: null } : no('unreachable', '連不到主機')) }).press('save-keys', { kind: 'quotes', inputs: { api: 'a', secret: 'b' } });
  assert.deepEqual([half.page, half.clear], [undefined, true]);
  assert.match(half.note, /只存進 API 金鑰.*連不到主機.*兩格要一起重填/);
  assert.deepEqual(await fakeUi({}, { 'set-secret': no('failed', '還不能放') }).press('save-keys', { kind: 'quotes', inputs: { api: 'a', secret: 'b' } }), { note: '還不能放', clear: true });
});

test('撤銷：兩台都列，同一個名字的先勾好；一個都沒勾不做；做不到的說之後會做', async () => {
  const { press, asked } = fakeUi({}, { revoke: { ok: true, result: { host: 0, pc: 1 } } });
  const [phone, old] = [LISTS.host.devices[0].id, LISTS.pc.devices[0].id];
  const { page } = await press('open', { page: 'devices-revoke', side: 'host', id: phone });
  const checks = page.blocks.filter((one) => one.kind === 'check');
  assert.deepEqual(checks.map((one) => [one.id, one.on]), [[`host:${phone}`, true], [`pc:${old}`, true], [`host:${LISTS.host.devices[1].id}`, false]]);
  assert.match(checks[1].small, /開之前會先撤銷/);
  assert.equal((await press('revoke', { checks: {} })).note, '至少勾一個');
  assert.equal((await fakeUi().press('revoke', { checks: { [`pc:${old}`]: true } })).note, '已撤銷 1 台');
  assert.match(checks[1].text, /^這台電腦的「工作用手機」$/);
  const done = await press('revoke', { checks: Object.fromEntries(checks.map((one) => [one.id, one.on])) });
  assert.deepEqual(asked.at(-1), ['revoke', { host: [phone], pc: [old] }]);
  assert.deepEqual([done.page, done.devices], [null, true]);
  assert.match(done.note, /這台電腦的 1 台現在做不到/);
  // 沒取名字的不亂猜。
  const plain = fakeUi({}, { devices: { ok: true, result: { host: { ...LISTS.host, devices: [{ ...LISTS.host.devices[0], name: '' }] }, pc: { ...LISTS.pc, devices: [{ ...LISTS.pc.devices[0], name: '' }], known: false } } } });
  const other = (await plain.press('open', { page: 'devices-revoke', side: 'host', id: phone })).page;
  assert.deepEqual(other.blocks.filter((one) => one.kind === 'check').map((one) => one.on), [true, false]);
  assert.match(words(other), /還沒看過這台電腦的清單/);
  assert.match(words(other), /主機的「iPhone 主畫面 App」/);
  // 從第二台按的，比的是第二台的名字。
  const [first, second] = LISTS.host.devices;
  const both = fakeUi({}, { devices: { ok: true, result: { host: LISTS.host, pc: { ...LISTS.pc, devices: [...LISTS.pc.devices, { ...LISTS.pc.devices[0], id: 'd'.repeat(18), name: second.name }] } } } });
  const third = (await both.press('open', { page: 'devices-revoke', side: 'host', id: second.id })).page;
  assert.deepEqual(third.blocks.filter((one) => one.kind === 'check' && one.on).map((one) => one.id), [`host:${second.id}`, `pc:${'d'.repeat(18)}`], first.name);
});

test('更多：每一列寫什麼、按了去哪', async () => {
  const rows = async (change, side = 'host') => (await fakeUi(change).press('open', { page: 'more', side })).page.blocks.map((one) => [one.title ?? one.text, one.text, one.button?.act, one.button?.args?.page]);
  assert.deepEqual(await rows({ kbars: { dir: 'D:\\k', at: NOW, copied: 3, bytes: 3 * 1024 ** 3, doing: null }, logsAt: NOW }), [
    ['備份', '今天 08:12，留最近 14 份\n面板開著時每天自動做一次', 'back-up', undefined],
    ['K 棒檔', '今天 16:20 抓了 3 個檔、3.0 GB', 'kbars', undefined],
    ['K 棒的資料夾', 'D:\\k', 'open', 'kbars'],
    ['記錄檔', '上次 今天 16:20，給 AI 找問題用', 'logs', undefined],
    ['主機的金鑰', '現在還不能放', 'open', 'keys'],
    ['主機的安全更新', '到 2031-06-30', 'open', 'support'],
  ]);
  const at = async (change, title) => (await rows(change)).find((one) => one[0] === title)?.slice(1, 3);
  const kbars = { dir: 'D:\\k', at: null, copied: null, bytes: null };
  assert.deepEqual([await at({ kbars: { ...kbars, doing: {} } }, 'K 棒檔'), await at({ kbars: { ...kbars, doing: { name: 'x', copied: 4 } } }, 'K 棒檔')], [['正在比對', undefined], ['正在抓第 5 個檔', undefined]]);
  assert.deepEqual([await at({ kbars: { ...kbars, doing: {} } }, 'K 棒的資料夾'), await at({ kbars: { ...kbars, doing: null }, trial: true }, 'K 棒的資料夾'), await at({ kbars: { ...kbars, dir: null, doing: null } }, 'K 棒的資料夾')], [undefined, undefined, undefined]);
  assert.deepEqual([await at({ kbars: { ...kbars, doing: null } }, 'K 棒檔'), await at({ backup: { at: null, late: false } }, '備份')], [['還沒同步過', 'kbars'], ['還沒有備份\n面板開著時每天自動做一次', 'back-up']]);
  const gate = async (keyGate) => (await at({ host: { ...HOST, keyGate } }, '主機的金鑰'))[0];
  assert.deepEqual([await gate({ kind: 'open' }), await gate({ kind: 'trial', until: NOW }), await gate({ kind: 'closed', unlocked: true })], ['驗過了，可以放', '准許驗一次', '關上了：下單鎖沒有開']);
  assert.deepEqual([await at(AWAY, '主機的金鑰'), await at(AWAY, '主機的安全更新')], [['連不到主機', 'open'], ['連不到主機', 'open']]);
  assert.deepEqual(await rows({}, 'pc'), [['和主機的連接', '連著', 'open', 'connect'], ['不再用主機', '這裡只管這台電腦', 'open', 'disconnect']]);
  assert.equal((await rows(AWAY, 'pc'))[0][1], '現在連不到');
  // 開著時跟著更新的那幾頁：沒有在填字的。
  const live = async (page, change) => (await fakeUi(change).press('open', { page })).page.live === true;
  assert.deepEqual([await live('more'), await live('keys'), await live('keys', { host: { ...HOST, keyGate: { kind: 'closed', unlocked: true } } }), await live('keys', { host: { ...HOST, keyGate: { kind: 'open' } } }), await live('support'), await live('connect')], [true, true, true, false, false, false]);
  const fields = async (page, change) => (await fakeUi(change).press('open', { page })).page.blocks.filter((one) => one.kind === 'input' || one.args?.clear).map((one) => [one.id ?? one.act, one.value ?? one.hint]);
  assert.deepEqual(await fields('support'), [['day', '2031-06-30'], ['support-ends', undefined]]);
  assert.deepEqual(await fields('support', { host: { ...HOST, supportEnds: null } }), [['day', '']]);
  assert.deepEqual([await fields('kbars'), await fields('kbars', { kbars: { ...kbars, dir: null, doing: null } }), await fields('connect')], [[['dir', 'D:\\kbars']], [['dir', '']], [['address', 'https://…'], ['code', undefined]]]);
});

test('更多：每一列說得出現在怎樣，動作做完在同一頁說結果；試跑時不備份、不同步', async () => {
  const { press } = fakeUi({}, { 'back-up': { ok: true, result: {} }, kbars: { ok: true, result: { copied: 2 } }, logs: { ok: true, result: { count: 3, folder: 'D:\\logs' } } });
  const note = async (act, args) => { const { page } = await press(act, args); assert.equal(page.title, '更多'); return page.blocks.find((one) => one.kind === 'note'); };
  assert.deepEqual([(await note('back-up')).text, (await note('kbars')).text, (await note('logs')).text], ['備份好了', '同步好了：抓了 2 個檔', '抓好了 3 個檔']);
  assert.deepEqual(buttons((await press('logs')).page.blocks).at(-1), ['打開那個資料夾', 'local:folder']);
  const bad = fakeUi({}, { 'back-up': no('disk', '存不進這台電腦'), logs: no('unreachable', '連不到主機') });
  assert.equal((await bad.press('logs')).page.blocks.find((one) => one.kind === 'note').text, '連不到主機');
  assert.deepEqual((await bad.press('back-up')).page.blocks.find((one) => one.kind === 'note'), { kind: 'note', bad: true, text: '存不進這台電腦' });
  const first = fakeUi({ kbars: { dir: null, at: null, copied: null, bytes: null, doing: null } });
  assert.equal((await first.press('kbars', {})).page.title, 'K 棒檔放哪裡');
  assert.deepEqual(first.asked, []);
  await first.press('kbars', { inputs: { dir: ' D:\\k ' } });
  assert.deepEqual(first.asked, [['kbars', { dir: 'D:\\k' }]]);
  const trial = (await fakeUi({ trial: true }).press('open', { page: 'more', side: 'host' })).page;
  assert.ok(!buttons(trial.blocks).some(([, act]) => act === 'back-up' || act === 'kbars'));
  assert.deepEqual(buttons((await fakeUi().press('open', { page: 'more', side: 'pc' })).page.blocks).map(([text]) => text), ['重新連接', '中斷'], '這台電腦那一頁不管主機的事');
  assert.equal((await fakeUi().press('open', { page: 'constructor' })).note, '沒有這一頁');
  assert.match((await fakeUi().press('toString')).note, /不認得/);
  const day = fakeUi({}, { 'support-ends': (args) => (args.day === '2031-06-30' || args.day === null ? { ok: true, result: null } : no('bad-args', 'x')) });
  assert.equal((await day.press('support-ends', { inputs: { day: ' 2031-06-30 ' } })).page.title, '更多');
  assert.match((await day.press('support-ends', { inputs: { day: '明年' } })).note, /2031-06-30/);
  assert.equal((await fakeUi({}, { 'support-ends': no('unreachable', '連不到主機') }).press('support-ends', { inputs: { day: '2031-06-30' } })).note, '連不到主機');
  await day.press('support-ends', { clear: true });
  assert.deepEqual(day.asked.at(-1), ['support-ends', { day: null }]);
});

test('第一次同步 K 棒要很久：不讓面板等，做完或沒做成寫在主機那一頁', async () => {
  for (const [answer, tone, text] of [[{ ok: true, result: { copied: 250 } }, 'gold', /抓了 250 個檔/], [no('disk', '磁碟滿了'), 'red', /磁碟滿了/]]) {
    let finish;
    const { press, view } = fakeUi({}, { kbars: () => new Promise((resolve) => { finish = () => { resolve(answer); }; }) }, { soon: async () => {} });
    assert.match(words((await press('kbars')).page), /正在同步，可以先做別的/);
    assert.deepEqual(view().tabs.host.blocks, []);
    finish();
    await new Promise((resolve) => { setImmediate(resolve); });
    const [card] = view().tabs.host.blocks;
    assert.equal(card.tone, tone);
    assert.match(card.text, text);
  }
});

test('連接、中斷：沒成功留在原頁說原因；上一台、主機上還沒撤銷的都說', async () => {
  const bad = fakeUi({ paired: false }, { connect: no('bad-code', '配對碼不對或過期了') });
  assert.deepEqual(await bad.press('connect', { inputs: { address: 'x', code: 'y' } }), { note: '配對碼不對或過期了' });
  const good = fakeUi({}, { connect: { ok: true, result: { forgot: 2 } } });
  assert.deepEqual(await good.press('connect', { inputs: {} }), { page: null, side: 'host' });
  assert.match(words(good.view().tabs.host.blocks), /還有 2 台弄丟的裝置/);
  const leave = async (result) => fakeUi({}, { disconnect: { ok: true, result } }).press('disconnect');
  assert.deepEqual(await leave({ told: true, id: 'ab', revoking: 0 }), { page: null, side: 'pc' });
  assert.match(words(await leave({ told: false, id: 'ab', revoking: 0 })), /revoke-panel ab/);
  assert.match(words(await leave({ told: true, id: 'ab', revoking: 1 })), /還有 1 台弄丟的裝置/);
  assert.match(words(await leave({ told: true, id: 'ab', revoking: 0, line: 'x kbars-standby off' })), /不會上傳 K 棒.*x kbars-standby off/s);
  // 最新的在這台電腦時，先叫他換回主機；連不到就只剩「還是要中斷」。
  const ask = async (change) => { const { page } = await fakeUi(change).press('open', { page: 'disconnect' }); return [buttons(page.blocks), /最新的資料在這台電腦/.test(words(page))]; };
  const END = ['取消', 'close'];
  assert.deepEqual(await ask({}), [[['中斷連接', 'disconnect'], END], false]);
  assert.deepEqual(await ask({ holder: 'pc', host: STANDBY }), [[['先換回主機', 'hand-back'], ['還是要中斷', 'disconnect'], END], true]);
  assert.deepEqual(await ask({ holder: 'pc', ...AWAY }), [[['還是要中斷', 'disconnect'], END], true]);
  assert.deepEqual(await ask({ holder: 'pc', trial: true }), [[['中斷連接', 'disconnect'], END], false]);
});

test('提醒：備份太久、快沒有安全更新、欠著的撤銷、做到一半被關掉；關掉面板前先說', () => {
  const blocks = (change, side = 'host') => words(fakeUi(change).view().tabs[side].blocks);
  assert.match(blocks({ backup: { at: NOW - 5 * 86_400_000, late: true } }), /備份停在 12-23/);
  assert.match(blocks({ backup: { at: null, late: true } }), /還沒有備份過/);
  assert.match(blocks({ host: { ...HOST, supportEndsSoon: true } }), /快沒有安全更新/);
  assert.match(blocks({ revoking: { host: 0, pc: 2 } }, 'pc'), /還有 2 台弄丟的裝置/);
  for (const side of ['host', 'pc']) assert.match(blocks({ interrupted: 'hand-back', host: OFF }, side), /上次換到一半/);
  assert.doesNotMatch(blocks({ interrupted: 'hand-back' }), /上次換到一半/, '主機開著就不用提');
  const leaving = (change) => fakeUi(change).view().leaving;
  assert.deepEqual([leaving({}), leaving({ trial: true, pc: 'running' })], [null, null]);
  assert.match(leaving({ pc: 'running', holder: 'pc' }), /主機就不知道/);
  assert.match(leaving({ doing: 'hand-back' }), /還在換/);
});

const DAY = 86_400_000;
const withBooks = (more, state = {}) => ({ ...state, books: { ...BOOKS, ...more } });
const NO_COPY = { host: null, pc: null };

test('帳務：沒有收集的人哪裡都不提；試跑時只說不備份', async () => {
  for (const [name, one] of (await scenes()).map((scene) => [scene.name, scene]).filter(([name]) => Number(name.slice(0, 2)) < 30)) assert.doesNotMatch(words(one), /帳務備份|復原碼|合併帳務|帳務檔/, name);
  const none = fakeUi();
  for (const page of ['books-merge', 'books-ask', 'books-confirm', 'books-held', 'books-orphan']) assert.equal((await none.press('open', { page })).note, '沒有這一頁', page);
  for (const act of ['take-over', 'ask-hand-back']) assert.doesNotMatch(words((await none.press(act)).page), /帳務/);
  const trial = fakeUi(withBooks({ late: true, orphan: true, confirm: { host: true, pc: true } }, { trial: true }));
  assert.doesNotMatch(words(trial.view()), /帳務/);
  const { page } = await trial.press('open', { page: 'more', side: 'host' });
  assert.deepEqual(page.blocks.filter((one) => /帳務/.test(one.title)).map((one) => [one.title, one.text, one.button]), [['帳務備份', '主機還在用模擬行情試跑，不備份', undefined]]);
});

test('復原碼：沒收好看得出還沒做；大字、複製的沒有換行，勾了才開始；之後看得到第二次', async () => {
  const rows = async (more, state) => (await fakeUi(withBooks(more, state)).press('open', { page: 'more', side: 'host' })).page.blocks.filter((one) => /帳務/.test(one.title)).map((one) => [one.title, one.text.split('\n')[0], one.button?.act, one.button?.args?.page]);
  assert.deepEqual(await rows({ code: false, at: NO_COPY }), [['帳務備份', '還沒開始：要先收好復原碼', 'open', 'books-code']]);
  assert.deepEqual(await rows({}), [['帳務備份', '今天 08:13，留最近 3 份', 'back-up-books', undefined], ['帳務的復原碼', '電腦壞了，要靠它打開帳務的備份', 'open', 'books-code']]);
  assert.deepEqual((await rows({ at: NO_COPY }))[0], ['帳務備份', '還沒有備份', 'back-up-books', undefined]);
  assert.deepEqual((await rows({ host: false, at: NO_COPY }))[0], ['帳務備份', '帳務還在這台電腦，換到主機時一起搬', undefined, undefined]);
  assert.deepEqual((await rows({ at: { host: null, pc: NOW } }, { holder: 'pc' }))[0][1], '今天 16:20，留最近 3 份');
  assert.deepEqual((await rows({ orphan: true, host: false }))[0].slice(2), ['open', 'books-orphan']);

  const id = 'f'.repeat(16);
  const show = (kept) => ({ 'books-code': { ok: true, result: { code: CODE, id, kept } } });
  const a = fakeUi(withBooks({ code: false, at: NO_COPY }), show(false));
  const { page } = await a.press('open', { page: 'books-code' });
  const code = page.blocks.find((one) => one.kind === 'code');
  assert.deepEqual([code.big, code.copy, code.text.split('\n').map((line) => line.length), code.text.replaceAll('\n', '-')], [true, CODE, [15, 15, 15, 15], CODE]);
  assert.deepEqual(page.blocks.find((one) => one.kind === 'go'), { kind: 'go', text: '開始備份', act: 'books-kept', args: { id }, needs: 'kept' });
  assert.ok(page.blocks.some((one) => one.kind === 'check' && one.id === 'kept'));
  assert.match(words(page), /不要貼給任何人/);
  assert.deepEqual(buttons((await fakeUi(withBooks(), show(true)).press('open', { page: 'books-code' })).page.blocks), [['好', 'close']]);
  assert.equal((await fakeUi(withBooks(), { 'books-code': no('key', '鑰匙讀不出來') }).press('open', { page: 'books-code' })).note, '鑰匙讀不出來');
  // 收好之後：主機有帳務就馬上做一份；欠著一次合併的接著合；還沒搬的說之後會搬。
  await a.press('books-kept', { id });
  assert.deepEqual(a.asked.slice(1), [['books-kept', { id }], ['back-up-books']]);
  assert.equal((await fakeUi(withBooks({ todo: { to: 'host', code: 'no-code', error: 'x' } })).press('books-kept', { id })).page.title, '把帳務合進主機');
  const later = fakeUi(withBooks({ host: false, at: NO_COPY }));
  assert.match(words((await later.press('books-kept', { id })).page), /換到主機時會一起合併/);
  assert.deepEqual(later.asked, [['books-kept', { id }]]);
  assert.equal((await fakeUi(withBooks(), { 'books-kept': no('changed', '換過了') }).press('books-kept', { id })).note, '換過了');
});

test('備份帳務：成功、變少、沒做成都說；太久沒備份、變少、主機沒有帳務了各有一張卡', async () => {
  const note = async (answer) => (await fakeUi(withBooks(), { 'back-up-books': answer }).press('back-up-books')).page.blocks.find((one) => one.kind === 'note');
  assert.equal((await note({ ok: true, result: { fetches: 9 } })).text, '帳務備份好了');
  assert.match((await note({ ok: true, result: { fetches: 3, fewer: true } })).text, /比上一份少/);
  assert.deepEqual(await note(no('damaged', '打不開')), { kind: 'note', bad: true, text: '打不開' });
  // 要好幾分鐘的不讓面板等：做完寫在主機那一頁，他去做別的而停下來的不提。
  for (const [end, title] of [[{ ok: true, result: { fetches: 9 } }, '帳務備份'], [no('damaged', '打不開'), '帳務沒有備份成'], [no('stopped', '先讓開'), undefined]]) {
    let finish;
    const slow = fakeUi(withBooks(), { 'back-up-books': () => new Promise((resolve) => { finish = resolve; }) }, { soon: async () => undefined });
    assert.match(words((await slow.press('back-up-books')).page), /正在備份，可以先做別的/);
    finish(end);
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(slow.view().tabs.host.blocks.find((one) => one.kind === 'card' && /帳務/.test(one.title))?.title, title);
  }
  assert.match(words((await fakeUi(withBooks({}, { doing: 'back-up-books' })).press('open', { page: 'more' })).page), /正在備份，可以先做別的/);
  const cards = (more, side = 'host', state = {}) => fakeUi(withBooks(more, state)).view().tabs[side].blocks.filter((one) => one.kind === 'card').map((one) => [one.title, one.button.act, one.button.args?.page]);
  assert.deepEqual(cards({}), []);
  assert.deepEqual(cards({ late: true, at: NO_COPY, code: false }), [['帳務還沒有備份過', 'open', 'books-code']]);
  assert.deepEqual(cards({ late: true, at: { host: NOW - 4 * DAY, pc: null } }), [['帳務的備份停在 12-24', 'back-up-books', undefined]]);
  assert.deepEqual(cards({ held: { host: 2, pc: 0 } }), [['主機的帳務變少了', 'open', 'books-held']]);
  assert.deepEqual([cards({ held: { host: 0, pc: 2 } }), cards({ held: { host: 0, pc: 2 } }, 'pc').map(([title]) => title)], [[], ['這台電腦的帳務變少了']]);
  assert.deepEqual(cards({ orphan: true, host: false }), [['主機上沒有帳務了', 'open', 'books-orphan']]);
  assert.deepEqual(cards({ late: true }, 'host', { host: null }).filter(([title]) => /帳務/.test(title)), [], '連不到主機時不叫他現在備份');
  // 變少了：合併回去要先說主機會停；不用了就照平常。
  const held = fakeUi(withBooks({ held: { host: 2, pc: 0 } }));
  assert.deepEqual(buttons((await held.press('open', { page: 'books-held', side: 'host' })).page.blocks).map(([, act]) => act), ['ask-books', 'books-release', 'close']);
  const { page } = await held.press('ask-books', { to: 'host', from: 'held' });
  assert.match(words(page), /手機和平板會斷線/);
  assert.deepEqual(page.blocks.find((one) => one.kind === 'go').args, { to: 'host', from: 'held' });
  assert.doesNotMatch(words((await fakeUi(withBooks({}, { host: STANDBY })).press('ask-books', { to: 'host' })).page), /斷線/);
  assert.equal((await held.press('books-release', { side: 'host' })).page, null);
  assert.deepEqual(held.asked, [['books-release', { side: 'host' }]]);
  // 刪掉以前的備份：先問。
  const gone = fakeUi(withBooks({ orphan: true, host: false }), { 'books-drop': { ok: true, result: { left: 0 } } });
  assert.deepEqual(buttons((await gone.press('open', { page: 'books-orphan' })).page.blocks).map(([, act]) => act), ['ask-books', 'ask-books-drop', 'close']);
  const asking = (await gone.press('ask-books-drop')).page;
  assert.match(words(asking), /3 份帳務備份都會刪掉/);
  assert.deepEqual([gone.asked, buttons(asking.blocks)[0]], [[], ['刪掉', 'books-drop']]);
  assert.equal((await gone.press('books-drop')).page, null);
  assert.match(words(gone.view().tabs.host.blocks), /帳務的備份刪掉了/);
  assert.match((await fakeUi(withBooks({ orphan: true }), { 'books-drop': { ok: true, result: { left: 2 } } }).press('books-drop')).note, /還有 2 份刪不掉/);
  const noCode = (await fakeUi(withBooks({ orphan: true, code: false })).press('open', { page: 'books-orphan' })).page;
  assert.deepEqual(noCode.blocks.find((one) => one.kind === 'go').args, { page: 'books-code' });
});

test('換過來、換回的帳務：先說會不會跟著；沒合成的說原因、可以再按，不說核對過；要問帳戶的一個一個列', async () => {
  const PC = { pc: 'running', holder: 'pc', host: STANDBY };
  const ahead = async (act, more, state) => words((await fakeUi(withBooks(more, state)).press(act)).page);
  assert.match(await ahead('take-over', {}), /帳務也會一起合併.*大約 1 到 3 分鐘/s);
  assert.match(await ahead('ask-hand-back', {}, PC), /大約 1 到 3 分鐘/);
  for (const more of [{ code: false }, { pc: false }]) assert.match(await ahead('ask-hand-back', more, PC), /大約 1 分鐘/);
  assert.match(fakeUi(withBooks({ todo: { to: 'host', code: 'no-code', error: 'x' } })).view().tabs.host.blocks[0].text, /影響，帳務都在/);
  assert.match(await ahead('ask-hand-back', { code: false }, PC), /帳務不會跟著換/);
  assert.doesNotMatch(await ahead('take-over', { host: false }), /帳務/, '主機沒有帳務就不提');
  assert.doesNotMatch(await ahead('ask-hand-back', { pc: false }, PC), /帳務/);
  const step = (more, change) => fakeUi({ ...withBooks(more), ...change }).view().tabs.host.blocks[0].items.map((one) => one.text);
  assert.ok(step({}, { doing: 'hand-back', step: 'books' }).includes('合併帳務'));
  assert.ok(!step({}, { doing: 'hand-back', step: 'books', books: null }).includes('合併帳務'));

  const said = async (result, more = {}, act = 'hand-back') => { const one = fakeUi(withBooks(more, PC), { [act]: { ok: true, result } }); await one.press(act, { to: 'host' }); return one.view().tabs.host.blocks.map((block) => [block.title, block.text, block.button?.act]); };
  assert.match((await said({ generation: 4, books: { done: true } }))[0][1], /帳務也合過去了，核對過一筆不少/);
  assert.match((await said({ generation: 4, books: { done: true, restored: 'damaged' } }))[0][1], /帳務檔壞了，先改用前一晚的/);
  const todo = { to: 'host', code: 'missing', error: '核對時有 2 筆資料沒有找到' };
  const [done, left] = await said({ generation: 4, books: { done: false, code: 'missing' } }, { todo });
  assert.doesNotMatch(done[1], /帳務/);
  assert.deepEqual([left[0], left[2]], ['帳務還沒合進主機', 'ask-books']);
  assert.match(left[1], /核對時有 2 筆資料沒有找到。\n看盤不受影響，兩邊的帳務都在/);
  // 自己再按一次的。
  assert.match((await said({ done: true, restored: 'missing' }, {}, 'books-merge'))[0].join(), /帳務合進主機了.*不見了/);
  assert.deepEqual((await said({ done: false }, { todo }, 'books-merge')).map(([title]) => title), ['帳務還沒合進主機']);
  assert.match((await said(null, {}, 'books-merge'))[0][0], /沒有要合併的帳務/);
  const failed = fakeUi(withBooks({}, { host: STANDBY }), { 'books-merge': no('failed', '這台電腦停不下來', { bothOff: true }) });
  await failed.press('books-merge', { to: 'host' });
  assert.match(words(failed.view().tabs.host.blocks), /兩邊可能都關著.*這台電腦停不下來/);

  // 開始合併就回主畫面，上一件的結果收掉。
  let during;
  const busy = fakeUi(withBooks({}, { host: STANDBY, holder: 'pc' }), { 'start-pc': no('failed', '沒有做成'), 'books-merge': () => { during = busy.view().tabs.pc.blocks; return no('failed', 'x'); } });
  await busy.press('start-pc');
  assert.equal(busy.view().tabs.pc.blocks.length, 1);
  busy.events.length = 0;
  await busy.press('books-merge', { to: 'pc' });
  assert.deepEqual([during, busy.events[0]], [[], { page: null, side: 'pc' }]);

  const ask = { to: 'host', code: 'ask', error: '看不出兩邊是不是同一個帳戶', ask: [{ account: 'sinopac-S1', same: 4, differ: 1 }, { account: 'sinopac-F1', same: 0, differ: 2 }] };
  const one = fakeUi(withBooks({ todo: ask }));
  assert.equal(one.view().tabs.host.blocks[0].button.args.page, 'books-ask');
  const { page } = await one.press('open', { page: 'books-ask' });
  assert.deepEqual(page.blocks.filter((block) => block.kind === 'row').map((block) => [block.title, block.text]), [['sinopac-S1', '4 筆一樣，1 筆只有一邊有'], ['sinopac-F1', '0 筆一樣，2 筆只有一邊有']]);
  assert.match(words(page), /主機會停一兩分鐘/);
  for (const state of [{ todo: { ...ask, to: 'pc' } }, { todo: ask }]) assert.doesNotMatch(words((await fakeUi(withBooks(state, state.todo.to === 'pc' ? {} : { host: STANDBY })).press('open', { page: 'books-ask' })).page), /一兩分鐘/);
  const { act, args } = page.blocks.find((block) => block.kind === 'go');
  await one.press(act, args);
  assert.deepEqual(one.asked, [['books-merge', { to: 'host', same: ['sinopac-S1', 'sinopac-F1'], from: undefined }]]);
  assert.match(words((await fakeUi(withBooks()).press('open', { page: 'books-ask' })).page), /已經處理好了/);
  // 合的是收起來的那一份：再試一次、答是同一個都還是它；先改用過前一晚的也說。
  const old = fakeUi(withBooks({ todo: { ...ask, from: 'held', restored: 'missing' } }));
  assert.match(old.view().tabs.host.blocks[0].text, /主機的帳務檔不見了，先改用前一晚的/);
  assert.equal((await old.press('open', { page: 'books-ask' })).page.blocks.find((block) => block.kind === 'go').args.from, 'held');
  // 不要合併了：卡片收得掉；不知道有沒有做到一半的，說可能不會再收集。
  const no3 = fakeUi(withBooks({ todo: { ...ask, code: 'interrupted' } }));
  assert.match(no3.view().tabs.host.blocks[0].text, /合好前，主機可能不會收集帳務/);
  assert.doesNotMatch(one.view().tabs.host.blocks[0].text, /不會收集/);
  const skips = (blocks) => blocks.filter((block) => block.act === 'books-skip').map((block) => block.args);
  assert.deepEqual([skips(page.blocks), skips((await no3.press('ask-books', { to: 'host' })).page.blocks), skips((await no3.press('ask-books', { to: 'host', from: 'held' })).page.blocks), skips((await no3.press('ask-books', { to: 'pc' })).page.blocks)], [[{ to: 'host' }], [{ to: 'host' }], [], []]);
  for (const [from, said] of [[undefined, /下次換過去時會再試一次/], ['held', /以前的備份都還在/]]) {
    const skip = fakeUi(withBooks({ todo: { ...ask, from } }), { 'books-skip': () => { skip.set(withBooks()); return { ok: true, result: null }; } });
    assert.equal((await skip.press('books-skip', { to: 'host' })).page, null);
    assert.match(words(skip.view().tabs.host.blocks), said);
    assert.deepEqual(skip.asked, [['books-skip', { to: 'host' }]]);
  }
  // 收好復原碼之後接著合併的，也是同一份。
  const coded = fakeUi(withBooks({ todo: { to: 'host', code: 'no-code', error: 'x', from: 'held' } }));
  assert.deepEqual((await coded.press('books-kept', { id: 'x' })).page.blocks.find((block) => block.kind === 'go').args, { to: 'host', from: 'held' });
  assert.deepEqual(fakeUi(withBooks({ todo: { ...todo, from: 'backup' } })).view().tabs.host.blocks[0].button.args, { to: 'host', from: 'backup' });

  // 重新確認帳戶：主機和電腦的指令不一樣。
  const sure = fakeUi(withBooks({ confirm: { host: true, pc: true } }), { 'books-line': { ok: true, result: ["& 'node' 'cli'", 'auto'] } });
  const line = async (side) => { const { blocks } = (await sure.press('open', { page: 'books-confirm', side })).page; const code = blocks.find((block) => block.kind === 'code'); assert.equal(blocks.filter((block) => block.kind === 'code')[1].text, side === 'pc' ? 'auto' : './istock admin accounting-auto on'); return [code.label, code.text, /，(主機|這台電腦)才會/.exec(blocks[0].text)[1]]; };
  assert.deepEqual([await line('host'), await line('pc')], [['先在主機的終端機輸入：', './istock admin accounting-confirm', '主機'], ['先在 PowerShell 貼上：', "& 'node' 'cli'", '這台電腦']]);
  await sure.press('books-confirmed', { side: 'pc' });
  assert.deepEqual(sure.asked.at(-1), ['books-confirmed', { side: 'pc' }]);
  assert.match(fakeUi(withBooks({}, { doing: 'books-host' })).view().leaving, /還在換/);
});

test('每一種畫面都畫得出來：鈕都有作用，沒有空的字、沒有 undefined', async () => {
  const all = await scenes();
  assert.equal(new Set(all.map((one) => one.name)).size, all.length);
  for (const { name, page, view } of all) {
    assert.doesNotMatch(words({ page, view }), /undefined|NaN|\[object/, name);
    for (const block of [...(page?.blocks ?? []), ...Object.values(view.tabs ?? {}).flatMap((tab) => tab.blocks)]) {
      assert.ok(block && (block.text || block.title || block.items || block.rows || block.label), `${name}：${words(block)}`);
      const { act } = block.button ?? block;
      if (act?.startsWith('local:')) assert.ok(['local:update', 'local:folder'].includes(act), act);
      else if (act) assert.notEqual((await fakeUi().press(act, { page: 'more' })).note, '不認得的動作：控制面板關掉再打開', act);
    }
  }
});
