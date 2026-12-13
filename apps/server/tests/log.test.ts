// 3-10 log：假的保管處裡的金鑰（原樣、「金鑰:密鑰」接在一起、base64、網址編碼）、金鑰樣式的字串、價格與數量、推播的端點，
// 走過錯誤的路徑之後，log 檔裡都找不到（docs/tasks/skeleton.md 3a 第 7 點）。假的金鑰在執行時拼出來，repo 裡沒有長得像金鑰的字串。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addDays, localTextToMicros } from '@istock/model';
import { createLogger, logFileName, redactText } from '../src/core/log.ts';

const NOW = localTextToMicros('2026-12-01T10:00:00', 'TWSE');

function tempDir(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'istock-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('3-10 保管處的值、接起來的寫法、base64、網址編碼、金鑰樣式、價格與數量、推播的端點都不進 log', async (t) => {
  const dir = tempDir(t);
  const apiKey = ['Fk', 'Q7', 'mX', '2v', 'Lp', '9w', 'Rz', '4T'].join('');
  const secret = ['s+', 'Q/', '8k', '=n', 'Y3', 'b?', 'Jw', '&5'].join('');
  const pair = `${apiKey}:${secret}`;
  const shaped = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  const endpoint = ['https://', 'push.example.invalid', '/send/', 'abc123'].join('');
  const logger = createLogger({ dir, now: () => NOW, secrets: () => [apiKey, secret] });
  const error = Object.assign(new Error(`login failed: ${pair} base64 ${Buffer.from(pair).toString('base64')} url ${encodeURIComponent(secret)} token ${shaped} at ${endpoint}?k=${apiKey}`), { code: 'EAUTH' });
  logger.error('source.login-failed', error, {
    price: 98765, size: 43210, bidPrice: 98760, volume: 55555,
    endpoint, headers: { authorization: `Basic ${Buffer.from(pair).toString('base64')}` },
    detail: `price=98765 size 43210 key ${Buffer.from(apiKey).toString('base64url')} raw ${secret}`,
    request: { path: `/api/v1/data?apiKey=${encodeURIComponent(apiKey)}` },
  });
  logger.warn('bad event name with spaces', { note: 'x' });
  await logger.close();
  const text = readFileSync(join(dir, logFileName(NOW)), 'utf8');
  const forbidden = [
    apiKey, secret, pair, encodeURIComponent(secret), encodeURIComponent(apiKey),
    Buffer.from(pair).toString('base64'), Buffer.from(apiKey).toString('base64url'), Buffer.from(secret).toString('base64'),
    shaped, endpoint, 'push.example.invalid', '98765', '43210', '98760', '55555',
  ];
  for (const value of forbidden) assert.ok(!text.includes(value), `log 裡有不該有的：${value.slice(0, 3)}…`);
  const lines = text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.event, 'source.login-failed');
  assert.equal(lines[0]!.level, 'error');
  assert.deepEqual(Object.keys(lines[0]!.error as object), ['name', 'code', 'message'], '錯誤不記堆疊');
  assert.equal(lines[1]!.event, 'invalid-event', '事件名稱不接受外面來的文字');
});

test('log 一天一個檔，留 14 天', async (t) => {
  const dir = tempDir(t);
  const old = join(dir, `istock-${addDays('2026-12-01', -14)}.log`);
  const kept = join(dir, `istock-${addDays('2026-12-01', -13)}.log`);
  writeFileSync(old, '{}\n');
  writeFileSync(kept, '{}\n');
  const logger = createLogger({ dir, now: () => NOW });
  logger.info('core.start', { bootId: 'abcd' });
  await logger.close();
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(kept), true);
  assert.equal(existsSync(join(dir, 'istock-2026-12-01.log')), true);
});

test('log：Windows 路徑（中間有空白）、各種價格與數量的寫法、使用者取的名字、金鑰的大小寫與十六進位都不進 log', async (t) => {
  const dir = tempDir(t);
  const apiKey = ['Fk', 'Q7', 'mX', '2v', 'Lp', '9w', 'Rz', '4T'].join('');
  // 自編的路徑：使用者名稱中間有空白，只遮前一半的話後一半會留下來。
  const winPath = ['C:', 'Users', 'Test Person', 'AppData', 'Local', 'iStock', 'userdata.sqlite'].join('\\');
  const logger = createLogger({ dir, now: () => NOW, secrets: () => [apiKey] });
  logger.error('a.win-path', new Error(`EPERM: operation not permitted, open '${winPath}'`));
  logger.error('a.zh', new Error('成交價 97531 張數 86420 不合理；現價 75.31、成交量 642 張、1,357 股、24.68 元'));
  logger.error('a.fields-text', new Error('bad row {"total_volume":13579,"buy_price":24.68} Close=97531 avg_price 75.31, cumVolume 8642 ohlc 1111/2222/3333/4444 at 5555@6666'));
  logger.info('a.fields', { value: 97531, shares: 86420, px: 75.31, label: '測試用的裝置名稱', deviceLabel: '測試用的另一個名稱', name: '測試用的群組名稱' });
  logger.info('a.secret-forms', { note: `${apiKey.toUpperCase()} ${apiKey.toLowerCase()} ${Buffer.from(apiKey).toString('hex')} ${Buffer.from(apiKey).toString('hex').toUpperCase()}` });
  await logger.close();
  const text = readFileSync(join(dir, logFileName(NOW)), 'utf8');
  const forbidden = [
    'Test Person', 'Person', 'AppData', 'userdata.sqlite',
    '97531', '86420', '75.31', '642', '1,357', '24.68', '13579', '8642', '1111', '2222', '3333', '4444', '5555', '6666',
    '測試用的裝置名稱', '測試用的另一個名稱', '測試用的群組名稱',
    apiKey.toUpperCase(), apiKey.toLowerCase(), Buffer.from(apiKey).toString('hex'), Buffer.from(apiKey).toString('hex').toUpperCase(),
  ];
  for (const value of forbidden) assert.ok(!text.includes(value), `log 裡有不該有的：${value.slice(0, 3)}…`);
  const lines = text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 5, '每一行都還是讀得懂的 JSON');
  assert.equal((lines[0]!.error as { message: string }).message, "EPERM: operation not permitted, open '<路徑>'");
});

test('log：路徑的種類 × 使用者名稱有沒有空白 × 有沒有引號，使用者名稱與主機名稱都不留下', () => {
  // 自編的名字與主機名稱，在執行時拼出來。
  const first = ['Te', 'st'].join('');
  const second = ['Per', 'son'].join('');
  const host = ['ho', 'st', '01'].join('');
  const win = (...parts: string[]) => parts.join('\\');
  const unix = (...parts: string[]) => ['', ...parts].join('/');
  const kinds: [string, (name: string) => string][] = [
    ['磁碟代號', (n) => win('C:', 'Users', n, 'AppData', 'Local', 'iStock', 'market.sqlite')],
    ['磁碟代號（/）', (n) => ['C:', 'Users', n, 'iStock', 'market.sqlite'].join('/')],
    ['網路磁碟', (n) => `\\\\${win(host, 'homes', n, 'iStock', 'market.sqlite')}`],
    ['長路徑的前綴', (n) => `\\\\?\\${win('C:', 'Users', n, 'iStock', 'server.lock')}`],
    ['WSL', (n) => unix('mnt', 'c', 'Users', n, 'iStock', 'market.sqlite')],
    ['Git Bash', (n) => unix('c', 'Users', n, 'iStock', 'market.sqlite')],
    ['Linux', (n) => unix('home', n, 'istock', 'market.sqlite')],
    ['macOS', (n) => unix('Users', n, 'Library', 'Application Support', 'iStock', 'market.sqlite')],
  ];
  const quotes: [string, (path: string) => string][] = [
    ['單引號', (path) => `ENOENT: no such file or directory, open '${path}'`],
    ['雙引號', (path) => `cannot open "${path}" for writing`],
    ['沒有引號', (path) => `unable to open database file: ${path} (14)`],
  ];
  let checked = 0;
  for (const [kind, make] of kinds) {
    for (const name of [first + second, `${first} ${second}`]) {
      for (const [quote, wrap] of quotes) {
        const out = redactText(wrap(make(name)), []);
        const left = [first, second, host].filter((word) => out.includes(word));
        assert.deepEqual(left, [], `${kind}｜${name.includes(' ') ? '有空白' : '沒有空白'}｜${quote}：${out.replaceAll(first, '<名>').replaceAll(second, '<姓>')}`);
        checked++;
      }
    }
  }
  assert.equal(checked, 48);
  // 路徑以外的字留著。
  assert.equal(redactText(`ENOENT: no such file or directory, open '${unix('home', first, 'x.sqlite')}'`, []), "ENOENT: no such file or directory, open '<路徑>'");
});

test('log：本機的名字（資料夾、家目錄、使用者名稱、電腦名稱）照字面換掉：名字有撇號、外接磁碟、沒有磁碟代號、相對路徑都不留下', async (t) => {
  // 自編的名字，在執行時拼出來：使用者名稱有撇號（愛爾蘭姓氏的寫法），資料夾在外接磁碟上。
  const user = ['O', "'", 'Tes', 'ter'].join('');
  const host = ['ws', '-lab', '07'].join('');
  const disk = ['Ext', ' Disk', ' Nine'].join('');
  const unix = (...parts: string[]) => ['', ...parts].join('/');
  const win = (...parts: string[]) => parts.join('\\');
  const dataDir = unix('Volumes', disk, 'iStock');
  const home = unix('home', user);
  const identities = [dataDir, home, user, host];
  const messages = [
    `ENOENT: no such file or directory, open '${unix('home', user, 'istock', 'market.sqlite')}'`,
    `cannot open "${unix('media', user, 'usb', 'iStock', 'market.sqlite')}"`,
    `unable to open database file: ${unix('run', 'media', user, 'usb', 'market.sqlite')} (14)`,
    `EACCES: permission denied, mkdir ${win('', 'Users', user, 'AppData', 'Local', 'iStock')}`,
    `EPERM: operation not permitted, rename ${win('..', '..', 'Users', user, 'iStock', 'server.lock')}`,
    `disk I/O error: ${dataDir}/market.sqlite-wal`,
    `connect ETIMEDOUT ${win('', '', host, 'share', 'iStock')}`,
    `ENOENT: open '${win('C:', 'USERS', user.toUpperCase(), 'iStock', 'market.sqlite')}'`,
  ];
  const left = (out: string) => [user, 'Tester', host, disk, 'Nine'].filter((word) => out.toLowerCase().includes(word.toLowerCase()));
  for (const message of messages) {
    const out = redactText(message, [], identities);
    assert.deepEqual(left(out), [], out.replaceAll(user, '<名>'));
  }
  // 交進來的是 \ 的寫法，訊息裡是 / 的（或反過來）也換。
  assert.deepEqual(left(redactText(`rename ${[disk, 'iStock', 'x'].join('/')} failed`, [], [[disk, 'iStock'].join('\\')])), []);
  // 經過 log 寫進檔案的也一樣；太短的名字（2 個字以下）不換，免得把一般的字也換掉。
  const dir = tempDir(t);
  const logger = createLogger({ dir, now: () => NOW, identities: [...identities, 'ab'] });
  for (const message of messages) logger.error('storage.open-failed', Object.assign(new Error(message), { code: 'EIO' }), { detail: 'ab ok' });
  await logger.close();
  const text = readFileSync(join(dir, logFileName(NOW)), 'utf8');
  assert.deepEqual(left(text), []);
  assert.ok(text.includes('ab ok'), '短的名字不換');
});

test('log：本機的名字後面那一截（私人的資料夾、檔名）、主機是本機的網址的連接埠與查詢字串都不留下：每一種寫法 × 每一種名字', () => {
  // 自編的名字與私人的字，在執行時拼出來。
  const folder = ['Priv', 'Folder', '42'].join('');
  const file = ['cert', 'file', '77'].join('');
  const code = ['48', '15', '16'].join('');
  const host = ['ws', '-lab', '07'].join('');
  const users = [['O', "'", 'Tes', 'ter'].join(''), ['甲', '乙'].join('')];
  const win = (...parts: string[]) => parts.join('\\');
  const unix = (...parts: string[]) => ['', ...parts].join('/');
  let checked = 0;
  for (const user of users) {
    const identities = [user, host];
    const shapes = [
      `ENOENT: open '${win('C:', 'Users', user, folder, `${file}.pfx`)}'`,
      `EACCES: permission denied, mkdir ${win('', 'Users', user, folder, file)}`,
      `EPERM: rename ${win('..', '..', 'Users', user, folder, file)}`,
      `unable to open database file: ${win('C:', 'Users', user, folder, 'market.sqlite')}`,
      `ENOENT: open '${unix('home', user, folder, file)}'`,
      `unable to open database file: ${unix('media', user, folder, file)} (14)`,
      `Cannot find module 'file://${unix('C:', 'Users', user, folder, `${file}.ts`)}'`,
      `EBUSY: open '${win('', '', host, folder, 'market.sqlite')}'`,
      `fetch failed: http://${host}:5173?code=${code}`,
      `fetch failed: http://${host}:5173/pair?code=${code}`,
    ];
    if (user.length >= 3) shapes.push(`EPERM: rename ${win(user, folder, file)}`);
    for (const message of shapes) {
      const out = redactText(message, [], identities).toLowerCase();
      for (const word of [user, host, folder, file, code]) assert.ok(!out.includes(word.toLowerCase()), `${out.replaceAll(user.toLowerCase(), '<名>')}`);
      checked++;
    }
  }
  assert.equal(checked, 21);
  // 2 個字的名字不在路徑裡時不換（一般的字）。
  assert.equal(redactText(`${['甲', '乙'].join('')} ok`, [], [['甲', '乙'].join('')]), `${['甲', '乙'].join('')} ok`);
});

test('log 寫不進去（今天的檔名被資料夾佔住）：伺服器不會結束，改成只印到標準輸出', async (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, logFileName(NOW)));
  const echoed: string[] = [];
  const logger = createLogger({ dir, now: () => NOW, echo: (line) => echoed.push(line) });
  logger.info('core.start', { bootId: 'abcd' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  logger.info('core.after', { ok: true });
  await logger.close();
  assert.ok(echoed.some((line) => line.includes('log.write-failed')), '寫不進去有印出來');
  assert.ok(echoed.some((line) => line.includes('core.after')), '之後的照樣印到標準輸出');
});
