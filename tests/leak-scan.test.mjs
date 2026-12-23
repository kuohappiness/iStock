// tools/leak-scan.mjs 的測試：每條偵測規則要擋的與不擋的、私人字詞清單、git hook 實際跑起來（docs/decisions/D-002.md）。
// 執行：node --test tests/*.test.mjs
// 這個檔本身也會被提交前的檢查掃到：像金鑰、身分證字號、email、路徑的字串一律在執行時才組出來（j(...)），不寫成字面。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkFile, checkIdent, checkPath, hashWordList, loadWords, parseWordList, repoTop, scanText } from '../tools/leak-scan.mjs';

const j = (...parts) => parts.join('');
const rules = (text, options) => [...new Set(scanText(text, { path: 'src/a.mjs', ...options }).map((finding) => finding.rule))];
const REPO = fileURLToPath(new URL('..', import.meta.url));
const temps = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'leak-scan-'));
  temps.push(dir);
  return dir;
};
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

/** 合法的身分證字號：A1 開頭的常見範例通過檢查碼（規格的例子）；最後一碼改掉就不合檢查碼。 */
const VALID_ID = j('A1', '23456789');
const INVALID_ID = j('A1', '23456788');
/** 看起來像隨機金鑰的 44 字 base64：用固定的算式做出 33 個位元組，每次一樣。 */
const RANDOM = Buffer.from(Array.from({ length: 33 }, (_, at) => (at * 97 + 13) % 256)).toString('base64');

describe('直接執行', () => {
  // repo 所在的路徑經過符號連結（或 Windows 的連接點）時，node 用真正的路徑載入，process.argv[1] 卻是連結的路徑。
  test('經過符號連結執行也會檢查，不會什麼都不做就通過', { skip: process.platform === 'win32' }, () => {
    const dir = tempDir();
    const link = join(dir, 'repo-link');
    symlinkSync(REPO, link);
    const message = join(dir, 'msg.txt');
    writeFileSync(message, j('回報給 someone', '@', 'gmail.com\n'));
    // commit-msg 也查作者與私人字詞清單：CI 的機器沒有設 git 的使用者、也沒有清單，這裡給一個 noreply 的作者與一份空的清單，
    // 讓擋下的原因只有訊息裡的 email。
    const noreply = j('noreply', '@', 'anthropic.com');
    const env = { ...process.env, CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList([]),
      GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: noreply, GIT_COMMITTER_NAME: 'Claude', GIT_COMMITTER_EMAIL: noreply };
    const run = spawnSync(process.execPath, [join(link, 'tools', 'leak-scan.mjs'), '--commit-msg', message], { cwd: link, encoding: 'utf8', env });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /外流檢查沒通過/);
  });
});

describe('規則：擋下', () => {
  const cases = [
    ['身分證字號', j('id: ', VALID_ID), 'tw-id'],
    ['身分證字號（小寫、全形）', j('a1', '23456789 ', 'Ａ１２３', '４５６７８９'), 'tw-id'],
    ['身分證字號（中間夾零寬空白）', j('A12345', '\u200b', '6789'), 'tw-id'],
    ['email', j('寄給 someone', '@', 'gmail.com'), 'email'],
    ['email（台灣的網域）', j('a.b', '@', 'mail.example-isp.com.tw'), 'email'],
    ['Windows 的使用者資料夾', j('C:', '\\Users\\', 'alice\\Desktop'), 'home-path'],
    ['JSON 裡跳脫過的 Windows 路徑', j('"C:', '\\\\Users\\\\', 'alice\\\\x"'), 'home-path'],
    ['macOS 的使用者資料夾', j('"/', 'Users/', 'alice/Desktop"'), 'home-path'],
    ['file 網址', j('file:///', 'Users/', 'alice/a.txt'), 'home-path'],
    ['Linux 的使用者資料夾', j('cd /', 'home/', 'alice/src'), 'home-path'],
    ['Git Bash 的使用者資料夾', j('cd /', 'c/Users/', 'alice/src'), 'home-path'],
    ['WSL 的使用者資料夾', j('ls /mnt/', 'c/Users/', 'alice/x'), 'home-path'],
    ['Cygwin 的使用者資料夾', j('"/cygdrive/', 'd/users/', 'alice/x"'), 'home-path'],
    ['Windows 預設的電腦名稱', j('DESKTOP-', 'AB12CD3'), 'machine-name'],
    ['iPhone 預設的名稱', j('王小明', '的iPhone'), 'machine-name'],
    ['裝置名稱中間有空白', j('王小明', '的 iPhone'), 'machine-name'],
    ['句子裡的裝置名稱', j('連到陳大文', '的MacBook Air'), 'machine-name'],
    ['有空白的裝置名稱放在引號裡', j('裝置叫「陳大文', '的 iPad」'), 'machine-name'],
    ['英文的裝置名稱', j('Alice', '’s MacBook Pro'), 'machine-name'],
    ['WebSocket 網址', j('ws', 's://', 'quotes.my-home.tw/feed'), 'server'],
    ['私人網段的 IP', j('連到 ', '192.168', '.1.5'), 'server'],
    ['IP 在句尾', j('連到 ', '10.0', '.0.8。'), 'server'],
    ['動態網域', j('nas.', 'duckdns', '.org'), 'server'],
    ['Tailscale 的網域', j('pc.tail1234.', 'ts', '.net'), 'server'],
    ['區域網路的主機名', j('ssh pc', '.local'), 'server'],
    ['指定式金鑰', j('API_KEY', '="abcd1234efgh"'), 'assigned-secret'],
    ['指定式金鑰（camelCase、冒號）', j('secretKey: "', 'Zx9', 'Qw7Er5Ty3"'), 'assigned-secret'],
    ['憑證密碼', j('cert_password = ', 'hunter2hunter2'), 'assigned-secret'],
    ['person_id', j('PERSON_ID=', 'B2', '00000000'), 'assigned-secret'],
    ['高熵字串', j('const k = "', RANDOM, '"'), 'entropy'],
    ['私鑰', j('-----BEGIN ', 'RSA PRIVATE KEY-----'), 'private-key'],
    ['憑證', j('-----BEGIN ', 'CERTIFICATE-----'), 'private-key'],
    ['GitHub 權杖', j('ghp_', 'a'.repeat(36)), 'vendor'],
    ['AWS 金鑰', j('AKIA', 'ABCDEFGHIJKLMNOP'), 'vendor'],
  ];
  for (const [name, text, rule] of cases) test(name, () => assert.ok(rules(text).includes(rule), `${rule} 沒擋到：${JSON.stringify(rules(text))}`));
});

describe('規則：放行', () => {
  const cases = [
    ['不合檢查碼的身分證字號', j('id: ', INVALID_ID)],
    ['比身分證字號長的數字', j('X', VALID_ID, '0')],
    ['允許的 email', j('Co-Authored-By: Claude <noreply', '@', 'anthropic.com>')],
    ['GitHub 的 noreply 信箱', j('1234+someone', '@', 'users.noreply.github.com')],
    ['範例網域', j('a', '@', 'example.com')],
    ['ssh 的 git@', j('git', '@', 'github.com:owner/repo.git')],
    ['圖檔名', j('icon', '@2x.png')],
    ['套件版本', j('react', '@18.3.1')],
    ['雲端的資料夾', j('/', 'home/', 'user/istock')],
    ['CI 的資料夾', j('/', 'home/', 'runner/work')],
    ['Claude 的資料夾', j('C:', '\\Users\\', 'claude\\x')],
    ['「path」當資料夾名稱的佔位字', j('git commit -m "C:', '\\\\Users\\\\', 'path note"')],
    ['佔位符', j('C:', '\\Users\\', '<使用者>\\x')],
    ['環境變數佔位符', j('C:', '\\Users\\', '%USERNAME%\\x')],
    ['網址裡的 /home/', j('https://example.com/', 'home/', 'about')],
    ['Git Bash 路徑的佔位字', j('/c/', 'Users/', 'user/x')],
    ['網址裡的 /c/Users/', j('https://example.com/', 'c/Users/', 'alice')],
    ['「使用者的 iPhone」', j('使用者', '的 iPhone 與 iPad')],
    ['「使用者的iPhone」', j('使用者', '的iPhone')],
    ['「某某的 iPhone」', j('某某', '的 iPhone')],
    ['「新的iPhone」', j('新', '的iPhone')],
    ['「不同的iPad」', j('不同', '的iPad')],
    ['「一般的 iPad」', j('在一般', '的 iPad 上')],
    ['文章裡的「舊一點的 iPad」', j('一般電腦和舊一點', '的 iPad 也跑得動')],
    ['「用舊一點的 iPad」', j('用舊一點', '的 iPad')],
    ['localhost 的 WebSocket', j('ws', '://', 'localhost:8080/feed')],
    ['佔位符的 WebSocket', j('ws', 's://', '${host}/feed')],
    ['127 開頭的 IP', j('127.0', '.0.1')],
    ['文件保留段的 IP', j('192.0', '.2.10')],
    ['版本號', j('v1.', '2.3.4')],
    ['五段的版本號', j('10.0', '.19041.1.2')],
    ['設定檔名', j('.claude/settings', '.local.json')],
    ['.env.local', j('.env', '.local')],
    ['程式裡的名稱', j('token: ', 'accessToken')],
    ['成員存取', j('key = ', 'item.id')],
    ['呼叫函式', j('apiKey = ', 'getKey(name)')],
    ['佔位符的值', j('API_KEY=', '<your-key>')],
    ['全是 x 的值', j('const apiKey = "', 'x'.repeat(20), '"')],
    ['GitHub Actions 的 secret', j('token: ', '${{ secrets.GITHUB_TOKEN }}')],
    ['名稱最後一段不是 key', j('keyName: "', 'watchlist-sort-order"')],
    ['git 的 commit 編號', 'e69ec75beaf286ee588ebc0d9e271b5e6dea957c'],
    ['UUID', '944a677a-0231-4fa7-8149-3a737eedffb4'],
    ['SRI 雜湊', j('integrity="sha512-', RANDOM, '"')],
    ['claude.ai 的網址', j('https://claude.ai/code/', RANDOM.replace(/[+/]/g, 'x'))],
    ['英文轉成的 base64（熵不夠）', 'Q2xhdWRlIGlzIGFuIEFJIGFzc2lzdGFudCBtYWRlIGJ5IEFudGhyb3BpYzEy'],
  ];
  for (const [name, text] of cases) test(name, () => assert.deepEqual(rules(text), []));
});

/** 「指定式金鑰與高熵字串的漏擋」那一列（backlog 技術債；骨架第 4 段 4c、4-16）的例子：以前漏掉，現在都要擋下。 */
describe('規則：以前漏掉的金鑰（4c）', () => {
  const blocked = [
    ['值有 $', j('password = "Pa$$', 'w0rd!x9"')],
    ['值有 % 與 *', j('apiKey: "ab%cd*', 'ef12gh"')],
    ['值有括號', j('secret = "(ab12)', '[cd34]{ef}"')],
    ['值有 <', j('token: "ab<cd', '12efgh"')],
    ['值有空白', j('API_SECRET = "abc 123 ', 'def 456"')],
    ['值有逗號', j('accessToken = "abc,123', ',def,456"')],
    ['值有分號', j("client_secret: 'abc;123", ";def;456'")],
    ['.env 的值有 $ 與括號（沒有引號）', j('DB_PASSWORD=Pa$$', 'w0rd(1)')],
    ['.env 加 export', j('export SECRET_KEY=ab*cd', '%12[x]')],
    ['名稱後面接數字', j('API_KEY_2="abcd', '1234efgh"')],
    ['名稱後面接環境', j('SECRET_KEY_PROD=abcd', '1234efgh')],
    ['token_value', j('token_value: "abcd', '1234efgh"')],
    ['DB_PASS', j('DB_PASS=hunter2', 'hunter2')],
    ['passphrase', j('passphrase = "correct horse ', 'battery staple"')],
    ['網址裡的 ?token=', j('https://api.example.com/v1/quote?token=abcd', '1234efgh')],
    ['網址裡的 &api_key=', j('fetch("https://api.example.com/x?a=1&api_key=abcd', '1234efgh")')],
    ['網址裡的 &sig=', j('https://cdn.example.com/f?exp=1&sig=Zx9Qw7', 'Er5Ty3Ab')],
  ];
  for (const [name, text] of blocked) test(name, () => assert.ok(rules(text).includes('assigned-secret'), JSON.stringify(rules(text))));

  const allowed = [
    ['範本的佔位', j('API_KEY = "<', 'your key>"')],
    ['代入的寫法', j('const secret = `Bearer ${', 'token}`')],
    ['GitHub Actions', j('token: "${{ secrets.', 'GITHUB_TOKEN }}"')],
    ['環境變數的引用', j('API_KEY=$', 'OTHER_API_KEY')],
    ['Windows 的環境變數', j('password = "%', 'DB_PASSWORD%"')],
    ['程式把字串拆開接起來', j(`token = "', 'ab12', 'cd34`, '"')],
    ['Markdown 的程式碼裡只有名稱', j('網址裡的 `token=`、配對碼與裝置的鑰匙。（說明）')],
    ['網址裡的佔位', j('https://api.example.com/x?token=<', 'token>')],
    ['網址裡不是金鑰的參數', j('https://example.com/search?q=abcd', '1234efgh&page=2')],
    ['名稱的最後一段不是金鑰也不是修飾', j('key_name: "watchlist-sort-order', '-2026"')],
    ['程式的呼叫（.env 以外沒有引號）', j('apiKey = keys[', '0]')],
    ['測試的程式碼字串', j("const PASS = \"import { test } from 'node:test';\\n", '";')],
  ];
  for (const [name, text] of allowed) test(`放行：${name}`, () => assert.deepEqual(rules(text), []));

  // 第 4 段第一輪審查 R1-S6：yaml、ini、docker-compose 沒有引號的值，含特殊字元時也要擋（以前看到這些字就當成程式）。
  // 13 種字 × 3 種寫法一起驗；同時，像程式的寫法（屬性、呼叫、索引、型別、正規表示式）照樣放行。
  test('沒引號的值含特殊字元：yaml、ini、compose 的寫法都擋（R1-S6）', () => {
    const forms = [(v) => j('api_key: ', v), (v) => j('secret_key = ', v), (v) => j('      - DB_PASSWORD=', v)];
    const missed = [];
    for (const char of ['$', '%', '*', '(', ')', '[', ']', '{', '}', '<', '>', '.', '&']) {
      const value = j('Zq8Lm2', char, 'Xv7Tn4Rb9Kc3');
      for (const [i, form] of forms.entries()) for (const path of ['config/x.yaml', 'docker-compose.yml', 'settings.ini']) {
        if (!rules(form(value), { path }).includes('assigned-secret')) missed.push(`${i}:${char}:${path}`);
      }
    }
    assert.deepEqual(missed, []);
  });
  const codeLike = [
    ['屬性', j('secret_key = settings.', 'SECRET_KEY')],
    ['可選的屬性與呼叫', j('const token = opts?.', 'auth?.token')],
    ['環境變數', j('api_key = os.environ[', '"API_KEY"]')],
    ['非 null 斷言', j('secrets: vault!.', 'names().length,')],
    ['型別', j('token: Promise<', 'string>;')],
    ['正規表示式', j('const TOKEN = /[A-Za-z0-9]', '{40,}/g;')],
    ['yaml 的參照', j('password: *default', '_password')],
    ['展開', j('apiKey: ...', 'defaults')],
    ['名稱帶一段數字', j('token = oauth2Client.', 'credentials.token')],
  ];
  for (const [name, text] of codeLike) test(`放行（像程式）：${name}`, () => assert.deepEqual(rules(text), []));

  // 第二輪審查 R2-S1：上面那一個固定的值剛好擋得下；換成亂數的前後半（固定的種子），設定檔裡一個都不能漏。
  test('設定檔裡沒引號的值：15 種字插在亂數英數字的開頭、中間或結尾（位置 0～16），一律擋（R2-S1、R3-S2）', () => {
    const range = (from, to) => Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(from.charCodeAt(0) + i)).join('');
    const alphabet = range('A', 'Z') + range('a', 'z') + range('0', '9');
    const forms = [(v) => j('api_key: ', v), (v) => j('secret_key = ', v), (v) => j('      - DB_PASSWORD=', v)];
    const paths = ['config/x.yaml', 'docker-compose.yml', 'settings.ini', 'app.properties', 'Dockerfile', '.env.production'];
    const missed = [];
    for (const char of ['$', '%', '*', '(', ')', '[', ']', '{', '}', '<', '>', '.', '&', '!', '/']) {
      for (let n = 0; n < 60; n++) {
        const bytes = createHash('sha512').update(`r2s1-${char}-${n}`).digest();
        let value = '';
        for (let k = 0; k < 16; k++) value += alphabet[bytes[k] % alphabet.length];
        const at = bytes[20] % 17;
        value = value.slice(0, at) + char + value.slice(at);
        const form = forms[n % forms.length];
        const path = paths[n % paths.length];
        if (!rules(form(value), { path }).includes('assigned-secret')) missed.push(`${path} ${char}`);
      }
    }
    assert.deepEqual(missed, []);
  });

  // 第二輪審查 R2-M1：程式、Markdown、commit 訊息與 PR 文字裡（還在用「像不像程式」判斷的地方），這幾種值也要擋。
  const notCode = [
    ['全英文字結尾一個 !', j('SuperSecret', 'Password!')],
    ['名稱後面直接接中文字', j('Hunter', '密碼', '12345678')],
    ['只有一個 / 開頭', j('/x8Lm2Xv7', 'Tn4Rb9Kc3Zq+a=')],
    ['& 開頭', j('&Hunter2', 'Hunter2')],
    ['名稱接 ) 再接英數字', j('abcDe)', 'Xv7Tn4Rb9Kc3')],
    ['( 裡面不像程式', j('Summer(', 'Xv7-Tn4Rb9Kc3')],
    ['. 後面不像名稱', j('Summer.', 'Xv7Tn4Rb9Kc3')],
  ];
  for (const [name, value] of notCode) {
    test(`程式與文字裡沒引號的值：${name}，擋（R2-M1、R2-S1）`, () => {
      for (const path of ['src/x.ts', 'docs/x.md', undefined]) {
        for (const text of [j('db_password: ', value), j('secret_key = ', value)]) {
          assert.ok(rules(text, { path }).includes('assigned-secret'), `${path} ${text}`);
        }
      }
    });
  }

  // 第三輪審查 R3-M1：「英文字＋一段數字」的值後面接收尾的標點、開頭接 ! 或 ( 的全英文字，在程式、Markdown、訊息裡也擋。
  // 句尾的 .（Taipei2024.）還漏：已經推上去的測試把字串切在 . 後面，擋了會讓歷史檢查失敗（記在 backlog）。
  test('程式與文字裡：名稱樣子的值後面接收尾的標點、開頭接 ! 或 (，擋（R3-M1）', () => {
    const missed = [];
    const values = [j('Taipei', '2024'), j('abcdefgh', '12345678'), j('Stock', 'Monkey77')];
    const shapes = [...[')', ']', '}', '）', '。', '、', '」', ':', '：'].flatMap((tail) => values.map((v) => v + tail)), j('!Welcome', 'TaipeiCity'), j('(Welcome', 'TaipeiCity'), j('!!Welcome', 'TaipeiCity')];
    for (const value of shapes) {
      for (const path of ['src/x.ts', 'docs/x.md', undefined]) {
        for (const text of [j('db_password: ', value), j('(token: ', value)]) {
          if (!rules(text, { path }).includes('assigned-secret')) missed.push(`${path} ${text}`);
        }
      }
    }
    assert.deepEqual(missed, []);
  });

  // 第三輪審查 R3-S1：只有設定檔才一律當成值；程式與文件不算。
  test('哪些檔算設定檔（R3-S1）', () => {
    const value = j('api_key: Summer.', 'Winter24x');
    for (const path of ['config/x.yaml', 'compose.yaml', 'docker-compose.override.yml', 'Dockerfile', 'Dockerfile.dev', 'api.Dockerfile', '.ENV.LOCAL', 'prod.env', '.npmrc', 'x.yaml.j2', 'config\\.npmrc', 'app.properties', 'x.toml']) {
      assert.ok(rules(value, { path }).includes('assigned-secret'), `${path} 是設定檔`);
    }
    const code = j('const apiKey = process.', 'env.API_KEY;');
    for (const path of ['env.ts', 'env.d.ts', 'src/env.mjs', 'compose.ts', 'composer.json', 'Dockerfile.md', 'docs/compose.md', 'dockerfile-lint.ts', 'yaml.ts']) {
      assert.deepEqual(rules(code, { path }), [], `${path} 是程式或文件`);
      assert.deepEqual(rules(value, { path }), [], `${path} 照「像不像程式」判斷`);
    }
  });
  test('設定檔裡放行：ini 的 %(名稱)s、指到檔的路徑、yaml 的參照（只在 yaml）、環境變數的代入（R3-S1、R3-S2）', () => {
    assert.deepEqual(rules(j('password = %(db_', 'password)s'), { path: 'settings.ini' }), []);
    assert.deepEqual(rules(j('ssl_certificate_key: /etc/nginx/ssl/', 'server.key'), { path: 'nginx.yaml' }), []);
    assert.deepEqual(rules(j('password: *default', '_password'), { path: 'config/x.yaml' }), []);
    assert.deepEqual(rules(j('DB_PASSWORD: $MYSQL_', 'ROOT_PASSWORD'), { path: 'docker-compose.yml' }), []);
    assert.ok(rules(j('password = *default', '_password'), { path: 'settings.ini' }).includes('assigned-secret'), 'ini 沒有參照');
    assert.ok(rules(j('api_key: $RP4dp8vA2', 'B4GiVxF'), { path: 'config/x.yaml' }).includes('assigned-secret'), '$ 開頭的亂數不是代入');
  });

  // 第二輪審查 R2-S2：這些常見的程式寫法放行（第一輪的修正一度誤擋）。
  const codeLike2 = [
    j('    this.password = this.#pass', 'word;'),
    j('    const token = this.#access', 'Token;'),
    j('  const apiKey = sha256(', 'input);'),
    j('  const secret = sha512(', 'password + salt);'),
    j('  const privateKey = ed25519.utils.', 'randomPrivateKey();'),
    j('  subscription = { key: keys.p256', 'dh, auth: keys.auth };'),
    j('  const token = hs256.', 'sign(payload);'),
    j('  const secretKey = (options.session', 'Key ?? defaultKey);'),
    j('  const hasToken = !!options.access', 'Token;'),
    j('  const secret = !config.secret', 'Required;'),
    j('  const key = utils.sha256', 'Hex(input);'),
    j('  const key = rsa2048.', 'generate();'),
    j('  key = x509.load', '_pem(data)'),
    j('  token = [...tokens].', 'pop();'),
    j('  secret = {...defaults}.', 'secretValue;'),
    j('  secret = keys[0x10]', ''),
    j('  password = user.password', 'Hash!;'),
    j('  const secret = Buffer.from(process.env.SEC', 'RET!, "hex");'),
    j('  // key = keys[0]）才放行；值裡有特殊字元的照樣擋'),
    j('  const token = match?.', '[1];'),
  ];
  for (const text of codeLike2) test(`放行（像程式，R2-S2）：${text.trim()}`, () => assert.deepEqual(rules(text, { path: 'src/x.ts' }), []));

  test('隨機的 40 字假金鑰：2,000 個裡漏掉的不超過 2 個（原本約 0.5%，也就是約 10 個）', () => {
    const range = (from, to) => Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(from.charCodeAt(0) + i)).join('');
    const alphabet = range('A', 'Z') + range('a', 'z') + range('0', '9');
    let missed = 0;
    for (let n = 0; n < 2000; n++) {
      // 每個假金鑰由編號的 SHA-512 決定（每次一樣）；每個位元組取 62 的餘數。
      const bytes = createHash('sha512').update(`fake-key-${n}`).digest();
      let key = '';
      for (let k = 0; k < 40; k++) key += alphabet[bytes[k] % alphabet.length];
      if (!rules(j('const k = "', key, '"')).includes('entropy')) missed++;
    }
    assert.ok(missed <= 2, `漏掉 ${missed} 個`);
  });
});

describe('leak-ok', () => {
  const soft = j('連到 ', '192.168', '.1.5');
  test('程式檔的軟規則：同一行寫理由就放行', () => assert.deepEqual(rules(j(soft, ' // leak-ok: 測試用的假位址')), []));
  test('沒寫理由不算', () => assert.deepEqual(rules(j(soft, ' // leak-ok:')), ['server']));
  test('Markdown 不接受', () => assert.deepEqual(rules(j(soft, ' leak-ok: 理由'), { path: 'docs/a.md' }), ['server']));
  test('commit 訊息不接受', () => assert.deepEqual(rules(j(soft, ' leak-ok: 理由'), { kind: 'message' }), ['server']));
  test('硬規則不接受', () => assert.deepEqual(rules(j(VALID_ID, ' // leak-ok: 理由')), ['tw-id']));
  test('每一條硬規則都不接受', () => {
    const words = loadWords({ root: '/nonexistent', env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList([j('王小', '明')]) } }).matcher;
    const hard = [
      ['private-key', j('-----BEGIN ', 'PRIVATE KEY-----')],
      ['vendor', j('token = ', 'ghp_', 'a'.repeat(36))],
      ['tw-id', j('id = ', VALID_ID)],
      ['email', j('to = "someone', '@', 'gmail.com"')],
      ['private-word', j('name = "王小', '明"')],
      ['words-key', j('value = "', hashWordList([]), '"')],
    ];
    for (const [rule, line] of hard) {
      assert.ok(rules(j(line, ' // leak-ok: 測試'), { words }).includes(rule), rule);
    }
  });
});

describe('檔名', () => {
  const blocked = ['cert.pfx', 'CERT.PFX', 'a/b/Key.P12', 'x.pem', 'server.key', 'ca.cer', 'data.csv', 'book.XLSX', 'trace.har', 'run.log',
    'note.ipynb', 'db.sqlite', 'a.zip', 'photo.JPG', 'doc.pdf', '.env', '.env.local', 'prod.env', '.envrc', '.npmrc', '.git-credentials',
    'id_rsa', 'id_ed25519.pub', 'credentials.json', 'tests/data.json', j('docs/', VALID_ID, '.md'), j('docs/', 'someone', '@', 'gmail.com.md')];
  for (const path of blocked) test(`擋下 ${path}`, () => assert.notDeepEqual(checkPath(path), []));
  const allowed = ['.env.example', 'docs/a.md', 'tests/leak-scan.test.mjs', 'tests/fixtures/quotes.json', 'assets/icons/app.png', 'tools/check.mjs'];
  for (const path of allowed) test(`放行 ${path}`, () => assert.deepEqual(checkPath(path), []));
});

// 測試資料的位置：每個套件自己的 tests/、test/、__tests__/ 都管（docs/backlog.md〈技術債〉、docs/tasks/skeleton.md 第 0 段）。
describe('測試資料的位置', () => {
  const where = (path) => checkPath(path).map((finding) => finding.what);
  const blocked = [
    ['packages/model/tests/quotes.json', 'packages/model/tests/'],
    ['apps/web/test/data.txt', 'apps/web/test/'],
    ['modules/chart/src/__tests__/bars.json', 'modules/chart/src/__tests__/'],
    ['tests/notes.md', 'tests/'],
    ['tests/fixtures', 'tests/'],
    ['packages/x/Tests/q.json', 'packages/x/Tests/'],
  ];
  for (const [path, dir] of blocked) test(`擋下 ${path}，說要搬到 ${dir}fixtures/`, () => assert.deepEqual(where(path), [`測試資料只放 ${dir}fixtures/`]));
  const allowed = ['packages/model/tests/encode.test.ts', 'packages/model/tests/fixtures/day.json', 'tests/test_probe.py', 'tests/README.md',
    'apps/web/__tests__/fixtures/a.txt', 'docs/tests.md', 'src/testing/a.json', 'tools/test-data.mjs'];
  for (const path of allowed) test(`放行 ${path}`, () => assert.deepEqual(where(path), []));
});

describe('測試資料的第一行：產生器、種子與參數', () => {
  const findings = (path, text) => checkFile({ path, bytes: Buffer.from(text) }).findings.map((finding) => finding.what);
  const HEADER = '測試資料的第一行沒寫產生器、種子與參數';
  const good = [
    ['tests/fixtures/day.txt', '# generator: adapters/sim/fixtures.ts seed: 7 params: {"instruments":3}\nSIM:0001 100\n'],
    ['packages/model/tests/fixtures/day.json', '{"fixture": {"generator": "adapters/sim/fixtures.ts", "seed": 7, "params": {}}, "trades": []}\n'],
    ['tests/fixtures/a.csv.txt', '// generator=tools/gen.mjs seed=1 params=none\n'],
    ['tests/fixtures/b.txt', '# generator: tools/gen.py seed: 2 params: {}\n'],
    ['tests/fixtures/README.md', '# 這個資料夾\n\n每個檔由產生器輸出。\n'],
    ['packages/x/Tests/Fixtures/c.txt', '# generator: g.ts seed: 3 params: {}\n'],
  ];
  for (const [path, text] of good) test(`放行 ${path}`, () => assert.deepEqual(findings(path, text), []));
  const bad = [
    ['沒有第一行的說明', 'tests/fixtures/day.txt', 'SIM:0001 100\n'],
    ['少了種子', 'tests/fixtures/day.txt', '# generator: adapters/sim/fixtures.ts params: {}\n'],
    ['產生器不是程式檔', 'tests/fixtures/day.txt', '# generator: by hand seed: 1 params: {}\n'],
    ['說明寫在第二行', 'packages/x/tests/fixtures/day.txt', 'x\n# generator: a.ts seed: 1 params: {}\n'],
  ];
  for (const [name, path, text] of bad) test(`擋下：${name}`, () => assert.deepEqual(findings(path, text), [HEADER]));
  test('fixtures/ 外面的檔不用寫', () => assert.deepEqual(findings('tests/a.test.mjs', 'export {};\n'), []));
});

describe('檔案內容與編碼', () => {
  const file = (path, bytes) => checkFile({ path, bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes) }).findings;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]), Buffer.alloc(100)]);
  test('有 BOM 的 UTF-16', () => assert.equal(file('a.txt', Buffer.from('\ufeffhello', 'utf16le')).length, 1));
  test('沒有 BOM 的 UTF-16', () => assert.equal(file('a.txt', Buffer.from('hello world, plain text', 'utf16le')).length, 1));
  test('UTF-16 裡的金鑰不會因為整檔跳過而放行', () => assert.notDeepEqual(file('a.txt', Buffer.from(j('AKIA', 'ABCDEFGHIJKLMNOP'), 'utf16le')), []));
  test('不是 UTF-8 的文字檔（Big5）', () => assert.equal(file('a.txt', Buffer.from([0xa4, 0xa4, 0xa4, 0xe5])).length, 1));
  test('白名單外的二進位檔', () => assert.equal(file('docs/shot.png', png).length, 1));
  test('圖示資料夾的 PNG', () => assert.deepEqual(file('assets/icons/app.png', png), []));
  test('圖示資料夾的 PNG 超過 300 KB', () => assert.equal(file('assets/icons/big.png', Buffer.concat([png, Buffer.alloc(300 * 1024)])).length, 1));
  test('圖示資料夾放了別種二進位檔', () => assert.equal(file('assets/icons/a.bin', png).length, 1));
  test('測試資料超過 64 KB', () => assert.equal(file('tests/fixtures/a.json', `# generator: g.ts seed: 1 params: {}\n${'a'.repeat(64 * 1024)}`).length, 1));
  test('測試程式裡的大段資料：整個檔超過 128 KB、一行超過 1,000 個字都擋；每個套件的 tests/ 也管', () => {
    assert.equal(file('tests/a.test.mjs', `const rows = [\n${'  1,\n'.repeat(30 * 1024)}];\n`).length, 1);
    assert.equal(file('packages/model/tests/a.test.ts', `const s = '${'a'.repeat(1001)}';\n`).length, 1);
    assert.match(file('adapters/sim/tests/a.test.ts', `x\nconst s = '${'a'.repeat(1001)}';\n`)[0].what, /第 2 行超過 1000 個字/);
    assert.deepEqual(file('packages/model/tests/a.test.ts', `const s = '${'a'.repeat(980)}';\n${'  1,\n'.repeat(1000)}`), []);
    // 測試資料夾以外的程式不受這條限制（照一般的 1 MB 上限）。
    assert.deepEqual(file('packages/model/src/a.ts', `const s = '${'a'.repeat(1001)}';\n`), []);
  });
  test('文字檔超過 1 MB', () => assert.equal(file('src/a.json', 'a\n'.repeat(600 * 1024)).length, 1));
  test('鎖檔不看熵', () => {
    assert.deepEqual(file('package-lock.json', j('"x": "', RANDOM, '"')), []);
    assert.notDeepEqual(file('src/a.json', j('"x": "', RANDOM, '"')), []);
  });
  test('.env.example 的值', () => {
    const findings = file('.env.example', 'A=\nB=<your-key>\nC=""\n# D=real\nE=real1234\nF=${HOME}\n');
    assert.deepEqual(findings.map((finding) => finding.line), [5]);
  });
  test('子模組不看', () => assert.deepEqual(checkFile({ path: 'x', bytes: Buffer.alloc(0), mode: '160000' }).findings, []));
});

describe('作者與 committer', () => {
  test('noreply 的信箱放行', () => {
    assert.deepEqual(checkIdent('Claude', j('noreply', '@', 'anthropic.com')), []);
    assert.deepEqual(checkIdent('Codex', j('1+someone', '@', 'users.noreply.github.com')), []);
  });
  test('真的信箱擋下', () => assert.equal(checkIdent('Claude', j('someone', '@', 'gmail.com')).length, 1));
  test('範例網域也不行：作者一定要是 noreply', () => assert.equal(checkIdent('Claude', j('a', '@', 'example.com')).length, 1));
  test('名稱只准清單裡的，一字不差；擋下的說明不印出那個名稱', () => {
    const noreply = j('noreply', '@', 'anthropic.com');
    for (const name of ['Claude', 'Gemini', 'Codex', 'GitHub', 'Kuo.Happiness']) assert.deepEqual(checkIdent(name, noreply), [], name);
    for (const name of ['', 'claude', 'Claude Opus', 'Claude\u200b', 'Zebra Quill', '測試用的假名字']) {
      const findings = checkIdent(name, noreply);
      assert.deepEqual(findings.map((finding) => finding.rule), ['ident'], name);
      if (name && !name.startsWith('Claude') && name !== 'claude') assert.equal(JSON.stringify(findings).includes(name), false);
    }
  });
});

describe('私人字詞', () => {
  const words = [j('王小', '明'), j('0912', '345678'), 'chen'];
  const cloud = (value) => loadWords({ root: tempDir(), env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: value } });
  const matcher = cloud(hashWordList(words)).matcher;
  const hits = (text) => scanText(text, { path: 'a.mjs', words: matcher }).filter((finding) => finding.rule === 'private-word').length;
  test('雜湊的清單比得到', () => {
    assert.equal(matcher.size, 3);
    assert.equal(hits(j('我是王', '小明')), 1);
  });
  test('中間有空白或符號、全形也比得到', () => {
    assert.equal(hits(j('王 小 ', '明')), 1);
    assert.equal(hits(j('電話 0912-', '345-678')), 1);
    assert.equal(hits(j('０９１２', '３４５６７８')), 1);
    assert.equal(hits('CHEN'), 1);
  });
  test('英文字母與數字要和前後的同類字分開', () => {
    assert.equal(hits('kitchen'), 0);
    assert.equal(hits(j('1', '0912345678')), 0);
    assert.equal(hits('chen-family'), 1);
    assert.equal(hits('chen2024'), 1);
  });
  test('擋下的訊息不印出那個字', () => {
    const findings = scanText(j('王小', '明'), { path: 'a.mjs', words: matcher });
    assert.equal(JSON.stringify(findings).includes(j('王小', '明')), false);
  });
  test('清單的金鑰出現在內容裡也擋', () => {
    const value = hashWordList(words);
    const own = cloud(value).matcher;
    assert.ok(scanText(value.split(':')[1], { words: own }).some((finding) => finding.rule === 'words-key'));
  });
  test('清單的值照格式就擋：沒載入清單、或用的是電腦上的明文清單時也擋', () => {
    const value = hashWordList(words);
    for (const options of [{}, { words: matcher }, { kind: 'message' }]) {
      for (const text of [value, `LEAK_SCAN_WORDS=${value}`, `值：${value}。`, hashWordList([])]) {
        assert.ok(scanText(text, options).some((finding) => finding.rule === 'words-key'), text);
      }
    }
    // 說明格式的文字不擋。
    assert.deepEqual(scanText('值的格式是 v1:<金鑰>:<字數>.<雜湊>', { path: 'a.md' }), []);
  });
  test('空清單：什麼都不擋，但算是有清單', () => {
    const loaded = cloud(hashWordList([]));
    assert.equal(loaded.matcher.size, 0);
    assert.deepEqual(scanText(j('王小', '明'), { words: loaded.matcher }), []);
  });
  test('雲端格式不對是錯誤，不是略過', () => {
    assert.ok(cloud('abc').error);
    assert.ok(cloud(j('v1:', 'short', ':')).error);
  });
  test('什麼都沒有：缺清單', () => assert.deepEqual(loadWords({ root: tempDir(), env: {} }), { missing: true }));
  test('使用者的電腦讀 .local 的明文清單', () => {
    const root = tempDir();
    mkdirSync(join(root, '.local'));
    writeFileSync(join(root, '.local', 'private-words.txt'), j('# 註解\n\n', '王小', '明\r\n'));
    const loaded = loadWords({ root, env: {} });
    assert.equal(loaded.matcher.size, 1);
    assert.equal(scanText(j('王小', '明'), { words: loaded.matcher }).length, 1);
  });
  test('雲端不認工作樹裡的明文清單', () => {
    const root = tempDir();
    mkdirSync(join(root, '.local'));
    writeFileSync(join(root, '.local', 'private-words.txt'), '');
    assert.deepEqual(loadWords({ root, env: { CLAUDE_CODE_REMOTE: 'true' } }), { missing: true });
  });
  test('明文清單有錯：UTF-16、太短的字', () => {
    assert.ok(parseWordList(Buffer.from('\ufeffab', 'utf16le')).error);
    assert.match(parseWordList(Buffer.from('ab\nx\n')).error, /第 2 行/);
    assert.deepEqual(parseWordList(Buffer.from('ab\n')).words, ['ab']);
  });
  test('行尾空一格接 # 的是註解，不併進那個字', () => {
    assert.deepEqual(parseWordList(Buffer.from(j('王小', '明 # 本人\nchen\t#拼音\nc#d\n'))).words, [j('王小', '明'), 'chen', 'cd']);
  });
});

describe('產生清單的網頁和偵測器算出一樣的值', () => {
  test('tools/private-words.html 的 hashList', async () => {
    const html = readFileSync(join(REPO, 'tools', 'private-words.html'), 'utf8');
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
    const { hashList } = new Function(`${script}\nreturn { hashList };`)();
    const key = Buffer.alloc(16, 7);
    const list = [j('王小', '明'), j('0912', '345678'), 'chen'];
    const fromPage = await hashList(list.join('\n'), new Uint8Array(key));
    assert.equal(fromPage.value, hashWordList(list.map((word) => word.toLowerCase()), key));
    assert.equal(cloud2(fromPage.value).matcher.size, 3);
  });
  test('網頁的行尾註解和偵測器一樣', async () => {
    const html = readFileSync(new URL('../tools/private-words.html', import.meta.url), 'utf8');
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
    const { hashList } = new Function(`${script}\nreturn { hashList };`)();
    const key = Buffer.alloc(16, 9);
    const fromPage = await hashList(j('王小', '明 # 本人\nchen\t#拼音'), new Uint8Array(key));
    assert.equal(fromPage.value, hashWordList([j('王小', '明'), 'chen'], key));
  });
  const cloud2 = (value) => loadWords({ root: tempDir(), env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: value } });
});

// ── git hook 實際跑起來 ───────────────────────────────────────────────

/** 暫存的 repo：放進這個 repo 的偵測器與 git hook，設好 core.hooksPath，另建一個 bare repo 當遠端。 */
function makeRepo({ words = [j('王小', '明')] } = {}) {
  const dir = tempDir();
  const work = join(dir, 'work');
  const remote = join(dir, 'remote.git');
  mkdirSync(work);
  const env = { ...process.env, CLAUDE_CODE_REMOTE: '', LEAK_SCAN_WORDS: '', GITHUB_ACTIONS: 'true', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (args, options = {}) => spawnSync('git', args, { cwd: work, env, encoding: 'utf8', ...options });
  const ok = (args, options) => {
    const result = run(args, options);
    assert.equal(result.status, 0, `${args.join(' ')}：${result.stderr}`);
    return result;
  };
  execFileSync('git', ['init', '-q', '--bare', remote], { env });
  ok(['init', '-q', '-b', 'main']);
  ok(['config', 'user.name', 'Claude']);
  ok(['config', 'user.email', j('noreply', '@', 'anthropic.com')]);
  ok(['remote', 'add', 'origin', remote]);
  for (const path of ['tools/leak-scan.mjs', 'tools/commit-progress.mjs', 'tools/cloud-guard/paths.mjs', 'tools/check.mjs', 'tools/ci-scope.mjs', 'tools/toolchain.mjs', 'tools/status-board.mjs', '.githooks/pre-commit', '.githooks/commit-msg', '.githooks/pre-push', '.githooks/pre-merge-commit']) {
    mkdirSync(join(work, path, '..'), { recursive: true });
    cpSync(join(REPO, path), join(work, path));
  }
  // pre-commit 也查狀態板：給一份沒有入口、三節都空的 roadmap。
  mkdirSync(join(work, 'docs'));
  writeFileSync(join(work, 'docs', 'roadmap.md'), [
    '# 開發現況', '', '## 現在在哪裡', '', '| 工作 | 狀態 | 下一步 | 等誰 | 入口 |', '|---|---|---|---|---|', '',
    '## 等觸發點', '', '| 工作 | 觸發點 | 入口 |', '|---|---|---|', '',
    '## 已完成', '', '最新的在最上面，由 `node tools/status-board.mjs` 產生。', '', '| 日期 | 工作 |', '|---|---|', '',
  ].join('\n'));
  for (const hook of ['pre-commit', 'commit-msg', 'pre-push', 'pre-merge-commit']) chmodSync(join(work, '.githooks', hook), 0o755);
  writeFileSync(join(work, '.gitignore'), '.local/\n');
  ok(['add', '.']);
  ok(['commit', '-q', '-m', 'init']);
  ok(['push', '-q', 'origin', 'main']);
  ok(['config', 'core.hooksPath', '.githooks']);
  if (words) {
    mkdirSync(join(work, '.local'));
    writeFileSync(join(work, '.local', 'private-words.txt'), `${words.join('\n')}\n`);
  }
  const write = (path, text) => {
    mkdirSync(join(work, path, '..'), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  const commit = (path, text, message = 'change') => {
    write(path, text);
    run(['add', '-f', '--', path]);
    return run(['commit', '-q', '-m', message]);
  };
  return { work, run, ok, write, commit, env };
}

/** 讀過稿的提交訊息。 */
const READ = 'change\n\nLeak-Read: clean';

describe('git hook', () => {
  test('pre-commit：擋下內容裡的私人字詞，訊息不印出那個字', () => {
    const repo = makeRepo();
    const result = repo.commit('a.md', j('我是王', '小明\n'));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /a\.md:1/);
    assert.equal(result.stderr.includes(j('王小', '明')), false);
  });
  test('pre-commit：git add -f 的憑證檔也擋', () => {
    const repo = makeRepo();
    assert.notEqual(repo.commit('CERT.PFX', 'x').status, 0);
  });
  test('pre-commit：乾淨的檔放行', () => {
    const repo = makeRepo();
    assert.equal(repo.commit('a.md', '# 標題\n').status, 0);
  });
  test('commit-msg：訊息裡的 email 與私人字詞', () => {
    const repo = makeRepo();
    assert.notEqual(repo.commit('a.md', 'a\n', j('ping someone', '@', 'gmail.com')).status, 0);
    assert.notEqual(repo.commit('b.md', 'b\n', j('fix for ', '王小', '明')).status, 0);
    assert.equal(repo.commit('c.md', 'c\n', 'fix: plain message').status, 0);
  });
  test('commit-msg：作者的信箱不是 noreply', () => {
    const repo = makeRepo();
    repo.write('a.md', 'a\n');
    repo.ok(['add', 'a.md']);
    const result = repo.run(['-c', j('user.email=someone', '@', 'gmail.com'), 'commit', '-q', '-m', 'x']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /noreply/);
  });
  test('commit-msg：分支名稱裡的私人字詞', () => {
    const repo = makeRepo();
    repo.ok(['switch', '-q', '-c', j('feature/', '王小', '明')]);
    assert.notEqual(repo.commit('a.md', 'a\n').status, 0);
  });
  test('pre-push：先加後刪的內容也擋，訊息指出是哪個 commit', () => {
    const repo = makeRepo({ words: [] });
    // 做出一個沒跑過 pre-commit 的 commit：在別的分支上先關掉 hook 做好，再快轉合併過來。
    repo.ok(['switch', '-q', '-c', 'side']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'placeholder']);
    repo.write('leak.md', j('ip ', '192.168', '.1.5\n'));
    repo.ok(['add', 'leak.md']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'add']);
    const bad = repo.ok(['rev-parse', '--short=7', 'HEAD']).stdout.trim();
    repo.ok(['rm', '-q', 'leak.md']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'remove']);
    repo.ok(['switch', '-q', 'main']);
    repo.ok(['merge', '-q', '--ff-only', 'side']);
    const result = repo.run(['push', 'origin', 'main']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`commit ${bad} 的 leak\\.md:1`));
  });
  test('pre-push：cherry-pick 進來的 commit 也掃（cherry-pick 不跑 pre-commit）', () => {
    const repo = makeRepo();
    repo.ok(['switch', '-q', '-c', 'side']);
    repo.write('token.md', j('token ', 'ghp_', 'a'.repeat(36), '\n'));
    repo.ok(['add', 'token.md']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'side']);
    const picked = repo.ok(['rev-parse', 'HEAD']).stdout.trim();
    repo.ok(['switch', '-q', 'main']);
    // hook 照常接著：cherry-pick 本身不跑 pre-commit，做得出這個 commit。
    repo.ok(['cherry-pick', picked]);
    assert.ok(repo.ok(['ls-files']).stdout.includes('token.md'));
    const result = repo.run(['push', 'origin', 'main']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /token\.md:1/);
  });
  test('pre-push：merge 進來的 commit 也掃', () => {
    const repo = makeRepo();
    repo.ok(['switch', '-q', '-c', 'side']);
    repo.write('b.md', j('寫給 someone', '@', 'gmail.com\n'));
    repo.ok(['add', 'b.md']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'side']);
    repo.ok(['switch', '-q', 'main']);
    repo.commit('a.md', 'a\n');
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'merge', '-q', '--no-edit', 'side']);
    const result = repo.run(['push', 'origin', 'main']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /b\.md:1/);
  });
  test('pre-push：分支名稱與作者', () => {
    const repo = makeRepo();
    repo.ok(['switch', '-q', '-c', j('x/', '王小', '明')]);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'x']);
    assert.notEqual(repo.run(['push', 'origin', 'HEAD']).status, 0);
    repo.ok(['switch', '-q', 'main']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', '-c', j('user.email=someone', '@', 'gmail.com'), 'commit', '-q', '--allow-empty', '-m', 'y']);
    const result = repo.run(['push', 'origin', 'main']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /作者/);
  });
  test('pre-push：標籤的訊息', () => {
    const repo = makeRepo();
    repo.ok(['tag', '-a', 'v1', '-m', j('release by ', '王小', '明')]);
    assert.notEqual(repo.run(['push', 'origin', 'v1']).status, 0);
  });
  test('pre-push：標籤或 ref 直接指到檔、資料夾，或標籤指到標籤，也掃', () => {
    const repo = makeRepo();
    repo.write('leak.md', j('寫給 someone', '@', 'gmail.com\n'));
    const blob = repo.ok(['hash-object', '-w', 'leak.md']).stdout.trim();
    // 資料夾：把檔放進暫存區做出 tree，不 commit（git add 不跑 pre-commit），再拿出來。
    repo.ok(['add', '-f', 'leak.md']);
    const tree = repo.ok(['write-tree']).stdout.trim();
    repo.ok(['rm', '-q', '--cached', 'leak.md']);
    repo.ok(['tag', 'blob-tag', blob]);
    repo.ok(['tag', 'tree-tag', tree]);
    repo.ok(['tag', '-a', 'annotated-blob', '-m', 'ok', blob]);
    repo.ok(['tag', '-a', 'inner', '-m', j('release by ', '王小', '明')]);
    repo.ok(['tag', '-a', 'outer', '-m', 'ok', 'inner']);
    const cases = [[`${blob}:refs/blobs/x`, /直接推送的檔（物件 [0-9a-f]{7}）/], ['blob-tag', /直接推送的檔（物件 [0-9a-f]{7}）/], ['tree-tag', /leak\.md:1/], ['annotated-blob', /直接推送的檔（物件 [0-9a-f]{7}）/], ['outer', /標籤/]];
    for (const [ref, where] of cases) {
      const result = repo.run(['push', 'origin', ref]);
      assert.notEqual(result.status, 0, ref);
      assert.match(result.stderr, /外流檢查沒通過/, `${ref}：${result.stderr}`);
      assert.match(result.stderr, where, ref);
    }
  });
  test('分支或標籤的名稱命中私人字詞：commit 與 push 都擋，訊息裡沒有那個字', () => {
    const repo = makeRepo();
    const word = j('王小', '明');
    repo.ok(['tag', '-a', word, '-m', 'x\n\nLeak-Read: clean']);
    const push = repo.run(['push', 'origin', word]);
    repo.ok(['switch', '-q', '-c', word]);
    const commit = repo.commit('a.md', 'a\n');
    for (const [result, where] of [[push, /指到物件 [0-9a-f]{7} 的分支或標籤名稱/], [commit, /目前的分支名稱/]]) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, where);
      assert.equal(result.stderr.includes(word), false, result.stderr);
    }
  });
  test('git worktree add 開的工作樹：用主要工作樹的清單', () => {
    const repo = makeRepo();
    const tree = join(repo.work, '..', 'linked');
    repo.ok(['worktree', 'add', '-q', '-b', 'linked', tree]);
    const loaded = loadWords({ root: tree, env: { CLAUDE_CODE_REMOTE: '' } });
    assert.equal(loaded.matcher?.size, 1, JSON.stringify(loaded));
    writeFileSync(join(tree, 'a.md'), j('謝謝王', '小明\n'));
    repo.ok(['add', 'a.md'], { cwd: tree });
    const result = repo.run(['commit', '-q', '-m', 'x'], { cwd: tree });
    assert.notEqual(result.status, 0, result.stderr);
    assert.match(result.stderr, /私人字詞/);
  });
  test('清單格式有錯：commit 與 push 都擋，不當成沒有清單', () => {
    const repo = makeRepo({ words: ['x'] });
    const commit = repo.commit('a.md', 'a\n');
    assert.notEqual(commit.status, 0);
    // pre-commit（tools/check.mjs）先擋；它沒擋的話 commit-msg 也會擋，所以看是哪一支擋的。
    assert.match(commit.stderr, /檢查沒通過（暫存區）[\s\S]*太短/);
    repo.write('b.md', 'b\n');
    repo.ok(['add', 'b.md']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'b']);
    const push = repo.run(['push', 'origin', 'main']);
    assert.notEqual(push.status, 0);
    assert.match(push.stderr, /太短/);
  });
  test('pre-push：乾淨的 commit 放行，遠端已有的不重掃', () => {
    const repo = makeRepo();
    assert.equal(repo.commit('a.md', 'a\n', READ).status, 0);
    assert.equal(repo.run(['push', '-q', 'origin', 'main']).status, 0);
    assert.equal(repo.commit('b.md', 'b\n', READ).status, 0);
    assert.equal(repo.run(['push', '-q', 'origin', 'main']).status, 0);
  });
  test('pre-merge-commit：merge 帶進來的檔', () => {
    const repo = makeRepo();
    repo.ok(['switch', '-q', '-c', 'side']);
    repo.write('b.md', j('寫給 someone', '@', 'gmail.com\n'));
    repo.ok(['add', 'b.md']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'side']);
    repo.ok(['switch', '-q', 'main']);
    repo.commit('a.md', 'a\n');
    assert.notEqual(repo.run(['merge', '-q', '--no-edit', 'side']).status, 0);
  });
});

describe('git hook：作者與 committer 的名稱（D-017）', () => {
  // 編的名字：擋下的訊息（CI 的 log 是公開的）不能印出來。
  const FAKE = 'Zebra Quill';
  const blocked = (result) => {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /名稱不在允許的清單裡[\s\S]*git config user\.name/);
    assert.equal(`${result.stdout}${result.stderr}`.includes('Zebra'), false, result.stderr);
  };
  test('git commit：設定裡、--author、環境變數的名稱都擋', () => {
    const repo = makeRepo();
    repo.write('a.md', 'a\n');
    repo.ok(['add', 'a.md']);
    blocked(repo.run(['-c', `user.name=${FAKE}`, 'commit', '-q', '-m', 'x']));
    const author = repo.run(['commit', '-q', '-m', 'x', `--author=${FAKE} <${j('noreply', '@', 'anthropic.com')}>`]);
    blocked(author);
    assert.match(author.stderr, /commit 的作者/);
    const committer = repo.run(['commit', '-q', '-m', 'x'], { env: { ...repo.env, GIT_COMMITTER_NAME: FAKE } });
    blocked(committer);
    assert.match(committer.stderr, /commit 的 committer/);
    for (const name of ['Gemini', 'Codex', 'Kuo.Happiness']) repo.ok(['-c', `user.name=${name}`, 'commit', '-q', '--allow-empty', '-m', 'x']);
  });
  test('git push 與 --history：沒跑 commit-msg 的 commit 也擋，說是哪個 commit 的作者還是 committer', () => {
    for (const [variable, who] of [['GIT_AUTHOR_NAME', '作者'], ['GIT_COMMITTER_NAME', 'committer']]) {
      const repo = makeRepo({ words: [] });
      repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', READ], { env: { ...repo.env, [variable]: FAKE } });
      const bad = repo.ok(['rev-parse', '--short=7', 'HEAD']).stdout.trim();
      const push = repo.run(['push', 'origin', 'main']);
      const history = spawnSync(process.execPath, ['tools/leak-scan.mjs', '--history'], { cwd: repo.work, env: repo.env, encoding: 'utf8' });
      for (const result of [push, history]) {
        blocked(result);
        assert.match(result.stderr, new RegExp(`commit ${bad} 的 ?${who}  名稱`));
        assert.match(result.stderr, /，1 個問題/);
      }
    }
  });
  test('標籤的 tagger', () => {
    const repo = makeRepo();
    repo.ok(['-c', `user.name=${FAKE}`, 'tag', '-a', 'v1', '-m', READ]);
    blocked(repo.run(['push', 'origin', 'v1']));
    // 名稱也寫在標籤名稱裡、又漏了讀稿：擋下的每一句都不帶標籤名稱。
    const ref = FAKE.replaceAll(' ', '-');
    repo.ok(['-c', `user.name=${ref}`, 'tag', '-a', ref, '-m', 'x']);
    const result = repo.run(['push', 'origin', ref]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /，2 個問題/);
    assert.equal(result.stderr.includes(ref), false, result.stderr);
  });
  test('讀不出作者的 commit：擋下，不是略過', () => {
    const repo = makeRepo();
    const tree = repo.ok(['rev-parse', 'HEAD^{tree}']).stdout.trim();
    const raw = `tree ${tree}\nauthor <${j('noreply', '@', 'anthropic.com')}> 1 +0000\ncommitter Claude <${j('noreply', '@', 'anthropic.com')}> 1 +0000\n\n${READ}\n`;
    const bad = repo.ok(['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], { input: raw }).stdout.trim();
    const result = repo.run(['push', 'origin', `${bad}:refs/heads/x`]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /的作者讀不出來，不放行/);
  });
});

describe('git hook：進度 Step／Next（D-017）', () => {
  test('git commit：還沒到最後一步卻沒寫 Next 就擋，寫了放行；沒有 Step 的不查', () => {
    const repo = makeRepo();
    const missing = repo.commit('a.md', 'a\n', 'x\n\nStep: 2/5\nLeak-Read: clean');
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /要有 Next:/);
    assert.equal(repo.commit('a.md', 'a\n', 'x\n\nStep: 2/5\nNext: wire b.md\nLeak-Read: clean\n\nCo-Authored-By: Claude <x>').status, 0);
    assert.equal(repo.commit('b.md', 'b\n', 'x\n\nStep: 5/5').status, 0);
    assert.equal(repo.commit('c.md', 'c\n', 'small fix').status, 0);
  });
  test('git commit：Step 或 Leak-Read 沒寫在最後一段就擋；編輯器裡的註解行不算', () => {
    const repo = makeRepo();
    for (const message of ['x\nStep: 5/5', 'x\n\nLeak-Read: clean\n\nmore text']) {
      const result = repo.commit('a.md', 'a\n', message);
      assert.notEqual(result.status, 0, message);
      assert.match(result.stderr, /要寫在訊息的最後一段/);
    }
    repo.write('msg.txt', 'x\n\nStep: 1/2\nNext: b\n# Step: 9/1\n# On branch main\n# ------------------------ >8 ------------------------\nStep: 7\n');
    const env = { ...repo.env, GIT_AUTHOR_NAME: 'Claude' };
    const run = spawnSync(process.execPath, ['tools/leak-scan.mjs', '--commit-msg', 'msg.txt'], { cwd: repo.work, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  });
  test('git commit：註解行的開頭照 git 的設定；換成別的時，# 開頭的行會存進去，照樣查', () => {
    const repo = makeRepo();
    for (const [key, mark] of [['core.commentChar', ';'], ['core.commentString', '//']]) {
      repo.ok(['config', key, mark]);
      repo.write('msg.txt', `x\n\nStep: 1/2\nNext: b\nLeak-Read: clean\n\n${mark} On branch main\n${mark} ------------------------ >8 ------------------------\ndiff\n`);
      const run = () => spawnSync(process.execPath, ['tools/leak-scan.mjs', '--commit-msg', 'msg.txt'], { cwd: repo.work, env: repo.env, encoding: 'utf8' });
      assert.equal(run().status, 0, run().stderr);
      repo.write('msg.txt', 'x\n\nLeak-Read: clean\n\n# kept by git\n');
      assert.match(run().stderr, /要寫在訊息的最後一段/);
      repo.ok(['config', '--unset', key]);
    }
    // auto 由 git 自己挑，當成預設的 #。
    repo.ok(['config', 'core.commentChar', 'auto']);
    repo.write('msg.txt', 'x\n\nLeak-Read: clean\n\n# On branch main\n');
    const auto = spawnSync(process.execPath, ['tools/leak-scan.mjs', '--commit-msg', 'msg.txt'], { cwd: repo.work, env: repo.env, encoding: 'utf8' });
    assert.equal(auto.status, 0, auto.stderr);
  });
  test('git commit -m、-F：註解行會存進去，照樣掃；用編輯器寫的才拿掉', () => {
    const repo = makeRepo();
    const WORD = j('王小', '明');
    for (const mark of ['#', ';']) {
      repo.ok(['config', 'core.commentChar', mark]);
      repo.write('msg.txt', `x\n\n${mark}${WORD}\n\nLeak-Read: clean\n`);
      for (const args of [['-m', `x\n\n${mark}${WORD}\n\nLeak-Read: clean`], ['-F', 'msg.txt']]) {
        const result = repo.run(['commit', '-q', '--allow-empty', ...args]);
        assert.notEqual(result.status, 0, mark);
        assert.match(result.stderr, /commit 訊息.*有私人字詞清單裡的字/);
      }
      // 開編輯器時 git 自己拿掉註解行，不誤擋。
      const env = { ...repo.env, GIT_EDITOR: 'cp msg.txt' };
      const edited = repo.run(['commit', '-q', '--allow-empty'], { env });
      assert.equal(edited.status, 0, edited.stderr);
      assert.equal(repo.ok(['log', '-1', '--format=%B']).stdout.includes(WORD), false);
    }
  });
  test('git commit：沿用 squash 過的訊息（標題有 PR 編號）時，前面幾則的進度留在中間不擋；要推還是要最後有 Leak-Read', () => {
    const repo = makeRepo();
    const body = 'feat: x (#1)\n\n* first\n\nStep: 1/2\nNext: x\nLeak-Read: clean\n\n* second';
    assert.equal(repo.commit('a.md', 'a\n', body).status, 0);
    const result = repo.run(['push', 'origin', 'main']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /還沒讀過稿/);
    const amend = repo.run(['commit', '-q', '--amend', '-m', `${body}\n\nStep: 2/2\nLeak-Read: clean`]);
    assert.equal(amend.status, 0, amend.stderr);
    assert.equal(repo.run(['push', 'origin', 'main']).status, 0);
  });
  test('git push 直接推網址：已經在遠端的舊訊息不查進度格式，這次新的照查', () => {
    const repo = makeRepo({ words: [] });
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'old\n\nStep: 9/2']);
    repo.ok(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const url = repo.ok(['remote', 'get-url', 'origin']).stdout.trim();
    assert.equal(repo.commit('a.md', 'a\n', READ).status, 0);
    const result = repo.run(['push', url, 'HEAD:refs/heads/x']);
    assert.equal(result.status, 0, result.stderr);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'x\n\nStep: 9/2\nLeak-Read: clean']);
    const bad = repo.run(['push', url, 'HEAD:refs/heads/y']);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /，1 個問題/);
  });
  test('git push：沒跑 commit-msg 的 commit 也查', () => {
    const repo = makeRepo();
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'x\n\nStep: 1/2\nLeak-Read: clean']);
    const result = repo.run(['push', 'origin', 'main']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /要有 Next:/);
  });
});

describe('git push：沒讀過稿就擋（D-017）', () => {
  const UNREAD = /個 commit 還沒讀過稿/;
  const push = (repo, ref = 'main') => repo.run(['push', 'origin', ref]);
  const refused = (result) => {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, UNREAD);
  };
  const allowed = (result) => assert.equal(result.status, 0, result.stderr);
  /** main 與 work 各多一個 commit；main 的已經推上去，切在 work 上。 */
  const forked = () => {
    const repo = makeRepo();
    repo.ok(['switch', '-q', '-c', 'work']);
    assert.equal(repo.commit('w.md', 'w\n', READ).status, 0);
    repo.ok(['switch', '-q', 'main']);
    assert.equal(repo.commit('m.md', 'm\n', READ).status, 0);
    allowed(push(repo));
    repo.ok(['switch', '-q', 'work']);
    return repo;
  };
  test('漏寫就擋，補上就放行；寫在最新的 commit 就涵蓋前面沒推的', () => {
    const repo = makeRepo();
    repo.commit('a.md', 'a\n');
    refused(push(repo));
    repo.commit('b.md', 'b\n');
    const both = push(repo);
    refused(both);
    assert.match(both.stderr, /2 個 commit 還沒讀過稿/);
    repo.ok(['commit', '-q', '--amend', '-m', READ]);
    allowed(push(repo));
    // 已經推過的不再要求。
    allowed(push(repo, 'main:refs/heads/copy'));
  });
  test('讀過之後又加的 commit 要再讀', () => {
    const repo = makeRepo();
    repo.commit('a.md', 'a\n', READ);
    repo.commit('b.md', 'b\n');
    const result = push(repo);
    refused(result);
    assert.match(result.stderr, /1 個 commit 還沒讀過稿/);
  });
  test('只認 Leak-Read: clean：別的值、寫在內文裡都不算', () => {
    for (const text of ['x\n\nLeak-Read: cleaned', 'x\n\nLeak-Read: 2 findings', 'x\n\nLeak-Read: clean\n\nmore text', 'x\nLeak-Read: clean']) {
      const repo = makeRepo();
      repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', text]);
      refused(push(repo));
    }
  });
  test('git 自己做的合併不用寫：合併 main 推得上去', () => {
    const repo = forked();
    repo.ok(['merge', '-q', '--no-edit', 'main']);
    assert.equal(/Leak-Read/.test(repo.ok(['log', '-1', '--format=%B']).stdout), false);
    allowed(push(repo, 'work'));
  });
  test('包一個 merge 繞不過去：合併進來的 commit 沒讀過照樣擋', () => {
    const repo = forked();
    repo.ok(['switch', '-q', '-c', 'side']);
    repo.commit('s.md', 's\n');
    repo.ok(['switch', '-q', 'work']);
    repo.commit('w2.md', 'w\n', READ);
    repo.ok(['merge', '-q', '--no-edit', 'side']);
    const result = push(repo, 'work');
    refused(result);
    assert.match(result.stderr, /1 個 commit 還沒讀過稿/);
  });
  test('合併時順手改了東西、自己寫了訊息：要讀過', () => {
    const extra = forked();
    extra.ok(['merge', '-q', '--no-commit', '--no-ff', 'main']);
    extra.write('extra.md', 'extra\n');
    extra.ok(['add', 'extra.md']);
    extra.ok(['commit', '-q', '--no-edit']);
    refused(push(extra, 'work'));
    const message = forked();
    message.ok(['merge', '-q', '-m', 'Merge main, plus a note about someone', 'main']);
    refused(push(message, 'work'));
    const body = forked();
    body.ok(['merge', '-q', '-m', "Merge branch 'main' into work\n\na note about someone", 'main']);
    refused(push(body, 'work'));
  });
  test('解過衝突的合併：要讀過；寫了 Leak-Read 就放行', () => {
    const repo = makeRepo();
    repo.ok(['switch', '-q', '-c', 'work']);
    repo.commit('a.md', 'work\n', READ);
    repo.ok(['switch', '-q', 'main']);
    repo.commit('a.md', 'main\n', READ);
    allowed(push(repo));
    repo.ok(['switch', '-q', 'work']);
    assert.notEqual(repo.run(['merge', '-q', '--no-edit', 'main']).status, 0);
    repo.write('a.md', 'main and work\n');
    repo.ok(['add', 'a.md']);
    repo.ok(['commit', '-q', '--no-edit']);
    refused(push(repo, 'work'));
    // 訊息看起來是 git 寫的也一樣：內容重新合併不出來。
    repo.ok(['commit', '-q', '--amend', '-m', "Merge branch 'main' into work"]);
    refused(push(repo, 'work'));
    repo.ok(['commit', '-q', '--amend', '-m', "Merge branch 'main' into work\n\nLeak-Read: clean"]);
    allowed(push(repo, 'work'));
  });
  test('有訊息的標籤也要寫', () => {
    const repo = makeRepo();
    repo.ok(['tag', '-a', 'v1', '-m', 'release']);
    const result = push(repo, 'v1');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /標籤物件 [0-9a-f]{7} 的訊息沒有 Leak-Read: clean/);
    repo.ok(['tag', '-a', 'v2', '-m', READ]);
    allowed(push(repo, 'v2'));
  });
  test('標籤直接指到檔或資料夾：沒地方寫讀稿結果，擋下；包一層寫了的標籤就放行', () => {
    const repo = makeRepo();
    repo.commit('docs/a.md', 'a\n', READ);
    for (const [what, target] of [['檔', 'HEAD:docs/a.md'], ['資料夾', 'HEAD:docs']]) {
      repo.ok(['tag', '-f', 'bare-name', target]);
      const result = push(repo, 'bare-name');
      assert.equal(result.stderr.includes('bare-name'), false, result.stderr);
      assert.notEqual(result.status, 0, what);
      assert.match(result.stderr, new RegExp(`直接是${what}，沒有訊息可以寫 Leak-Read`));
      repo.ok(['tag', '-f', '-a', 'noted', '-m', READ, target]);
      allowed(push(repo, '+refs/tags/noted'));
    }
  });
  test('CI 的 --history 不查進度與讀稿：squash 後幾則接在一起的訊息、以前沒寫的都通過', () => {
    const repo = makeRepo({ words: [] });
    const squashed = 'feat: x (#1)\n\n* first\n\nStep: 1/2\nLeak-Read: clean\n\n* second\n\nStep: 9/2\n\n---------\n\nCo-authored-by: Claude <x>';
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', squashed]);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'old\n\nStep: 9/2']);
    const result = spawnSync(process.execPath, ['tools/leak-scan.mjs', '--history'], { cwd: repo.work, env: repo.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  });
});

describe('檢查程式當掉也擋', () => {
  test('讀不到檔的內容：擋下，不當成空檔', () => {
    const repo = makeRepo();
    assert.equal(repo.commit('a.md', 'gone\n', READ).status, 0);
    const oid = repo.ok(['rev-parse', 'HEAD:a.md']).stdout.trim();
    rmSync(join(repo.work, '.git', 'objects', oid.slice(0, 2), oid.slice(2)), { force: true });
    const result = repo.run(['push', 'origin', 'main']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /的 a\.md：讀不到內容，不放行/);
  });
  for (const [what, text] of [['丟出例外', 'throw new Error("x");\n'], ['語法錯誤', 'export const = ;\n'], ['執行到一半出錯', 'export const parseProgress = () => { throw new Error("x"); };\nexport const stripComments = (text) => text;\nexport const isSquashMessage = () => true;\nexport const isPlainMergeMessage = () => true;\n']]) {
    test(`tools/commit-progress.mjs ${what}：commit 與 push 都不放行`, () => {
      const repo = makeRepo();
      repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', READ]);
      writeFileSync(join(repo.work, 'tools', 'commit-progress.mjs'), text);
      assert.notEqual(repo.commit('a.md', 'a\n', READ).status, 0);
      assert.equal(repo.ok(['log', '--format=%s']).stdout.trim().split('\n').length, 2);
      assert.notEqual(repo.run(['push', 'origin', 'main']).status, 0);
    });
  }
});

// CI 的整段歷史掃描（D-002 第 7 點 C 批，docs/backlog.md〈技術債〉）：故意放進又刪掉的假金鑰也要擋下。
// makeRepo 的環境沒有私人字詞清單，就是 CI 的情況。
describe('--history：整段歷史', () => {
  const history = (cwd, env) => spawnSync(process.execPath, ['tools/leak-scan.mjs', '--history'], { cwd, env, encoding: 'utf8' });
  test('放進又刪掉的假金鑰：失敗，指出是哪個 commit 的哪個檔，不印出抓到的內容', () => {
    const repo = makeRepo({ words: [] });
    repo.write('keys.mjs', j('export const token = "', 'ghp_', 'a'.repeat(36), '";\n'));
    repo.ok(['add', 'keys.mjs']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'add']);
    const bad = repo.ok(['rev-parse', '--short=7', 'HEAD']).stdout.trim();
    repo.ok(['rm', '-q', 'keys.mjs']);
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'remove']);
    const result = history(repo.work, repo.env);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, new RegExp(`commit ${bad} 的 keys\\.mjs:1`));
    assert.equal(result.stderr.includes('ghp_'), false);
  });
  test('乾淨的歷史：通過，寫出掃了幾個 commit', () => {
    const repo = makeRepo({ words: [] });
    assert.equal(repo.commit('a.md', '# 標題\n').status, 0);
    const result = history(repo.work, repo.env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /整段歷史的外流檢查通過：2 個 commit/);
  });
  test('淺層 clone：失敗，不假裝掃完', () => {
    const repo = makeRepo({ words: [] });
    assert.equal(repo.commit('a.md', '# 標題\n').status, 0);
    const shallow = join(repo.work, '..', 'shallow');
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo.work}`, shallow], { env: repo.env });
    const result = history(shallow, repo.env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /淺層 clone.*fetch-depth: 0/);
  });
});

// 每個找私人字詞清單的地方都測：commit-msg 與 pre-push（leak-scan.mjs）、pre-commit（check.mjs --staged）；
// gh、GitHub 工具與 session 開場的測試在 block-dangerous-git、guard-tools、cloud-setup 的測試檔。
describe('缺私人字詞清單就擋（D-002 第 6 點）', () => {
  const MISSING = /找不到私人字詞清單，先不放行/;
  test('pre-commit：擋下', () => {
    const repo = makeRepo({ words: null });
    const result = repo.commit('a.md', 'a\n');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /檢查沒通過（暫存區）[\s\S]*找不到私人字詞清單/);
  });
  test('commit-msg：擋下', () => {
    const repo = makeRepo({ words: null });
    repo.write('msg.txt', 'fix: plain message\n');
    const result = spawnSync(process.execPath, ['tools/leak-scan.mjs', '--commit-msg', 'msg.txt'], { cwd: repo.work, env: repo.env, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, MISSING);
  });
  test('pre-push：擋下', () => {
    const repo = makeRepo({ words: null });
    repo.ok(['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'x']);
    const result = repo.run(['push', 'origin', 'main']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, MISSING);
  });
  // 另外兩家 AI 的雲端靠這個：放一份空的清單就能提交，不放就擋（D-002 第 6 點、D-017）。
  test('清單在但是 0 個字：雲端的環境變數、電腦上的檔都放行，commit 與 push 都過', () => {
    const cloud = makeRepo({ words: null });
    const env = { ...cloud.env, CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList([]) };
    cloud.write('a.md', 'a\n');
    cloud.ok(['add', 'a.md']);
    cloud.ok(['commit', '-q', '-m', READ], { env });
    cloud.ok(['push', '-q', 'origin', 'main'], { env });
    const local = makeRepo({ words: [] });
    assert.equal(local.commit('a.md', 'a\n', READ).status, 0);
    local.ok(['push', '-q', 'origin', 'main']);
  });
  test('雲端的環境變數有字：commit 擋得到', () => {
    const repo = makeRepo({ words: null });
    repo.write('a.md', j('謝謝王', '小明\n'));
    repo.ok(['add', 'a.md']);
    const result = repo.run(['commit', '-q', '-m', 'x'], { env: { ...repo.env, CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList([j('王小', '明')]) } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /私人字詞/);
  });
  test('雲端：工作樹裡有清單檔、沒有環境變數，一樣擋', () => {
    const repo = makeRepo();
    repo.write('a.md', 'a\n');
    repo.ok(['add', 'a.md']);
    const result = repo.run(['commit', '-q', '-m', 'x'], { env: { ...repo.env, CLAUDE_CODE_REMOTE: 'true' } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, MISSING);
  });
  test('看整個 repo（CI 沒有清單）：不擋，只說沒比對私人字詞', () => {
    const repo = makeRepo({ words: null });
    const result = spawnSync(process.execPath, ['tools/check.mjs'], { cwd: repo.work, env: repo.env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /沒有私人字詞清單，私人字詞沒有比對/);
  });
  test('--words-status：找不到時 exit 1', () => {
    const repo = makeRepo({ words: null });
    const result = spawnSync(process.execPath, ['tools/leak-scan.mjs', '--words-status'], { cwd: repo.work, env: repo.env, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, MISSING);
  });
});

test('repoTop：repo 裡的子資料夾回最上層；不是 repo 回 undefined（6c：清單照指令所在的 repo 找）', () => {
  const base = mkdtempSync(join(tmpdir(), 'istock-top-'));
  try {
    const repo = join(base, 'repo');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    assert.equal(realpathSync(repoTop(join(repo, 'sub'))), realpathSync(repo));
    assert.equal(repoTop(base), undefined);
    assert.equal(repoTop(undefined), undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

describe('骨架第 6 段 6c：「名稱 = 值」以外設金鑰的寫法（第 4 段 R1-N6、R1-S6）', () => {
  const value = j('Zq8Lm2', 'Xv7Tn4Rb9Kc3');
  const blocked = [
    ['PowerShell 的 $env:', j('$env:SJ_API_KEY = "', value, '"'), 'scripts/x.ps1'],
    ['PowerShell 的 $env:（沒有空白）', j('$env:SJ_SEC_KEY="', value, '"'), 'scripts/x.ps1'],
    ['Set-Item Env:', j('Set-Item Env:SJ_API_KEY "', value, '"'), 'scripts/x.ps1'],
    ['Set-Item -Path Env: -Value', j('Set-Item -Path Env:API_TOKEN -Value "', value, '"'), 'scripts/x.ps1'],
    ['[Environment]::SetEnvironmentVariable', j('[Environment]::SetEnvironmentVariable("SJ_SEC_KEY", "', value, '", "User")'), 'scripts/x.ps1'],
    ['setx', j('setx SJ_API_KEY "', value, '"'), 'docs/x.md'],
    ['setx 沒有引號', j('setx /m DB_PASS', 'WORD ', value), 'docs/x.md'],
    ['命令列的 --api-key 值', j('shioaji server start --api-key ', value), 'docs/x.md'],
    ['TypeScript 的型別標註', j('const apiKey: string = "', value, '";'), 'src/x.ts'],
    ['Python 的型別標註', j('api_key: str = "', value, '"'), 'src/x.py'],
    ['可選的型別與聯集', j('let token?: string | undefined = "', value, '"'), 'src/x.ts'],
    ['補審 N8：PowerShell 的 ${env:}', j('${env:SJ_API_KEY} = "', value, '"'), 'scripts/x.ps1'],
    ['補審 N8：Set-Content Env:', j('Set-Content Env:SJ_SEC_KEY "', value, '"'), 'scripts/x.ps1'],
    ['補審 N8：Set-Item 值寫在前面', j('Set-Item -Value "', value, '" -Path Env:SJ_API_KEY'), 'scripts/x.ps1'],
    ['補審 N8：Authorization: Bearer', j('Authorization: Bearer ', value), 'docs/x.md'],
    ['補審 N8 的再審：物件裡的 Authorization', j('const headers = { "Authorization": "Bearer ', value, '" };'), 'src/x.ts'],
    ['補審 N8 的再審：單引號的值', j("fetch(url, { headers: { Authorization: 'Bearer ", value, "' } });"), 'src/x.ts'],
    ['補審 N8 的再審：headers.set', j("headers.set('Authorization', 'Bearer ", value, "');"), 'src/x.ts'],
    ['Dockerfile 的 ENV 名稱 值（backlog 技術債）', j('ENV SJ_API_KEY ', value), 'Dockerfile'],
    ['補審 N8：curl -H 的 Bearer', j('curl -H "Authorization: Bearer ', value, '" http://127.0.0.1:8700/'), 'docs/x.md'],
  ];
  for (const [name, text, path] of blocked) test(`擋下：${name}`, () => assert.ok(rules(text, { path }).includes('assigned-secret'), text));
  const allowed = [
    ['$env: 讀環境變數', '$key = $env:SJ_API_KEY', 'scripts/x.ps1'],
    ['$env: 指到別的變數', '$env:SJ_API_KEY = $plainKey', 'scripts/x.ps1'],
    ['setx 佔位符', 'setx SJ_API_KEY "<你的金鑰>"', 'docs/x.md'],
    ['--api-key 接環境變數', 'shioaji server start --api-key $SJ_API_KEY', 'docs/x.md'],
    ['--token 接下一個參數', 'tool --token --verbose', 'docs/x.md'],
    ['--password-file 是檔名', 'tool --password-file secrets/pw.txt', 'docs/x.md'],
    ['型別標註接呼叫', 'const apiKey: string = readKey(config);', 'src/x.ts'],
    ['型別標註接屬性', 'const token: string | undefined = options.auth?.token;', 'src/x.ts'],
    ['比較不是指定', 'if (token: string == other) {}', 'src/x.ts'],
    ['Dockerfile 的 ENV 接代入', 'ENV SJ_API_KEY $' + '{SJ_API_KEY}', 'Dockerfile'],
    ['Dockerfile 的 ENV 不是金鑰的名稱', j('ENV BUILD_LABEL ', value), 'Dockerfile'],
    ['補審 N8：Bearer 接代入', 'Authorization: `Bearer ${options.auth()}`', 'src/x.ts'],
    ['補審 N8 的再審：Bearer 後面接變數', "headers.set('Authorization', 'Bearer ' + accessToken);", 'src/x.ts'],
    ['補審 N8 的再審：單層大括號的範本', 'Authorization: Bearer {personal_access_token}', 'docs/x.md'],
    ['補審 N8：Bearer 佔位符', 'Authorization: Bearer <金鑰>:<密鑰>', 'docs/x.md'],
    ['補審 N8：Set-Item 值寫在前面但不是金鑰的名稱', j('Set-Item -Value "', value, '" -Path Env:PATH_EXTRA'), 'scripts/x.ps1'],
    ['物件的箭頭函式', 'const keys: Record<string, string> = {};', 'src/x.ts'],
  ];
  for (const [name, text, path] of allowed) test(`放行：${name}`, () => assert.deepEqual(rules(text, { path }), []));
});

test('補審 129：帶型別標註的樣式遇到一行 30 萬字的英數字串，1 秒內掃完（原本約 2 分鐘）', () => {
  const line = `const note = "${'ab1'.repeat(100_000)}";`;
  const started = Date.now();
  rules(line, { path: 'src/x.ts' });
  assert.ok(Date.now() - started < 1_000, `${Date.now() - started} ms`);
});

test('補審 129 的再審：沒有引號的 30 萬字一行（英數、連字號、點夾在中間）也 1 秒內掃完（原本約 108 秒）', () => {
  for (const line of ['ab1'.repeat(100_000), 'a-'.repeat(150_000), '1a.'.repeat(100_000)]) {
    const started = Date.now();
    rules(line, { path: 'src/x.ts' });
    assert.ok(Date.now() - started < 1_000, `${Date.now() - started} ms`);
  }
});

test('補審 129 的再審：名稱前面接數字或連字號的照樣擋（--api-key=、9abc 的 abc）', () => {
  const value = ['Zq', '7Lm', 'P2x', 'Vb9', 'Rk4'].join('');
  assert.notDeepEqual(rules(`run --api-key=${value}`, { path: 'src/x.sh' }), []);
  assert.notDeepEqual(rules(`const x = 1; 9api_key = "${value}"`, { path: 'src/x.ts' }), []);
});
