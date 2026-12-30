// installer/linux/compose.yml（docs/tasks/linux-host.md 3.1、第 2 段）：使用者上傳的就是這一個檔，權限寫錯不會有人發現。
// 每個服務該有的限制在這裡各寫一份，拿掉任何一條就紅；真的有沒有效由 tools/linux-host-check.mjs 在 Docker 上查。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { IMAGES, OUTPUT, render } from '../tools/linux-compose.mjs';

const START = new URL('../installer/linux/start/', import.meta.url);
const text = readFileSync(OUTPUT, 'utf8').replaceAll('\r\n', '\n');

/** 只認這個檔用到的寫法：縮排的對應與清單、`|` 的整段文字、引號、`{}`。看不懂就丟出錯誤，不猜。 */
function parse(source) {
  const lines = source.split('\n');
  let at = 0;
  const indentOf = (line) => /^ */.exec(line)[0].length;
  const skip = () => { while (at < lines.length && /^\s*(#.*)?$/.test(lines[at])) at++; };
  const scalar = (value) => {
    if (value === '{}') return {};
    if (/^".*"$/.test(value)) return JSON.parse(value);
    assert.doesNotMatch(value, /^[[{&*!>'"%@`]/, `看不懂的寫法：${value}`);
    return value === 'true' ? true : value === 'false' ? false : value;
  };
  const literal = (parent) => {
    const from = at;
    while (at < lines.length && (lines[at] === '' || indentOf(lines[at]) > parent)) at++;
    const body = lines.slice(from, at);
    const indent = indentOf(body.find((line) => line !== ''));
    return body.map((line) => line.slice(indent)).join('\n').trimEnd();
  };
  const block = (indent) => {
    skip();
    if (/^ *- /.test(lines[at])) {
      const list = [];
      for (skip(); at < lines.length && indentOf(lines[at]) === indent && lines[at].slice(indent).startsWith('- '); skip()) {
        const value = lines[at++].slice(indent + 2);
        list.push(value === '|' ? literal(indent) : scalar(value));
      }
      return list;
    }
    const map = {};
    for (skip(); at < lines.length && indentOf(lines[at]) === indent; skip()) {
      const [, key, value] = /^([A-Za-z_-]+):(?: (.+))?$/.exec(lines[at].slice(indent)) ?? assert.fail(`看不懂的一行：${lines[at]}`);
      assert.ok(!(key in map), `${key} 寫了兩次`);
      at++;
      if (value !== undefined) map[key] = scalar(value);
      else { skip(); map[key] = block(indentOf(lines[at])); }
    }
    return map;
  };
  const result = block(0);
  skip();
  assert.equal(at, lines.length, `有沒讀到的：${lines[at]}`);
  return result;
}

const compose = parse(text);

test('compose.yml 是照來源產生的', () => {
  assert.equal(text, render(), '跑 node tools/linux-compose.mjs --write');
});

test('每個服務的帳號、網路、特權、看得到的地方，剛好是這些', () => {
  const shape = (service) => ({
    user: service.user, groups: service.group_add ?? [], network: service.network_mode ?? service.networks, add: service.cap_add ?? [], restart: service.restart, volumes: service.volumes,
  });
  assert.deepEqual(Object.fromEntries(Object.entries(compose.services).map(([name, service]) => [name, shape(service)])), {
    prepare: {
      user: '0:0', groups: [], network: 'none', add: ['CHOWN'], restart: 'no',
      volumes: ['app:/app', 'data:/data', 'keys:/keys', 'ask:/ask', 'sockets:/run/istock', 'tailscale:/state', 'control:/control', 'serve-status:/serve-status', 'build:/build'],
    },
    tailscale: {
      user: '10002:10010', groups: [], network: ['tailscale'], add: [], restart: 'unless-stopped',
      volumes: ['tailscale:/state', 'control:/control', 'serve-status:/serve-status', 'sockets:/run/istock:ro'],
    },
    forward: { user: '0:10002', groups: [], network: 'none', add: [], restart: 'no', volumes: ['control:/control'] },
    istock: {
      user: '10001:10001', groups: ['10010'], network: ['istock'], add: [], restart: 'unless-stopped',
      volumes: ['app:/app', 'data:/data', 'keys:/keys', 'ask:/ask', 'sockets:/run/istock', 'serve-status:/serve-status:ro', 'build:/build:ro'],
    },
    builder: { user: '10003:10003', groups: [], network: ['builder'], add: [], restart: 'unless-stopped', volumes: ['ask:/ask:ro', 'build:/build'] },
  });
});

test('容器的名稱、用什麼程式開、健康檢查多久一次', () => {
  const start = ({ container_name: name, entrypoint }) => [name, ...entrypoint.map((part) => (part.includes('\n') ? '…' : part))].join(' ');
  assert.deepEqual(Object.values(compose.services).map(start), [
    'istock-prepare sh -c …', 'istock-tailscale sh -c … istock-tailscale …', 'istock-forward sh -c …', 'istock bash -c … istock …', 'istock-builder bash -c … istock-builder …',
  ]);
  const { test: command, ...times } = compose.services.tailscale.healthcheck;
  assert.deepEqual(command.slice(0, 3), ['CMD', 'sh', '-c']);
  // 查一次的上限要比健康檢查的短，不然來不及寫下錯誤就被砍掉。
  assert.ok(Number(/timeout (\d+) tailscale/.exec(command[3])[1]) < 30);
  // 伺服器把超過 150 秒沒更新的狀態檔當成查詢失敗。
  assert.deepEqual(times, { interval: '60s', timeout: '30s', retries: '3' });
  assert.equal(compose.services.istock.working_dir, '/app');
});

test('每個服務都唯讀、拿掉特權、鎖定映像，沒有別的設定混進來', () => {
  const allowed = new Set(['image', 'platform', 'container_name', 'user', 'group_add', 'networks', 'network_mode', 'read_only', 'cap_drop', 'cap_add', 'security_opt', 'restart', 'tmpfs', 'environment', 'volumes', 'healthcheck', 'entrypoint', 'stop_grace_period', 'working_dir', 'logging']);
  for (const [name, service] of Object.entries(compose.services)) {
    assert.equal(service.read_only, true, name);
    assert.deepEqual(service.cap_drop, ['ALL'], name);
    assert.deepEqual(service.security_opt, ['no-new-privileges:true'], name);
    assert.equal(service.platform, 'linux/amd64', name);
    assert.ok(Object.values(IMAGES).includes(service.image), name);
    assert.match(service.image, /^[a-z/]+:[a-z0-9.-]+@sha256:[0-9a-f]{64}$/, name);
    // 不開主機的埠、不用高權限、不掛主機的東西；不是每個版本的 Docker 都支援的寫法（cpus、init、configs…）也進不來。
    for (const key of Object.keys(service)) assert.ok(allowed.has(key), `${name} 的 ${key}`);
    if (service.tmpfs) assert.deepEqual(service.tmpfs, ['/tmp'], name);
  }
  assert.equal(compose.services.istock.stop_grace_period, '90s');
  // 記錄的上限先只在一個容器試：登入網址、摘要都要在別的容器的記錄裡看得到。
  assert.deepEqual(Object.entries(compose.services).filter(([, { logging }]) => logging).map(([name, { logging }]) => [name, logging]), [['builder', { driver: 'json-file', options: { 'max-size': '5m', 'max-file': '2' } }]]);
  assert.deepEqual(compose.networks, { tailscale: {}, istock: {}, builder: {} });
  for (const [name, volume] of Object.entries(compose.volumes)) assert.deepEqual(volume, { name: `istock-${name}` });
  assert.deepEqual(Object.keys(compose).sort(), ['networks', 'services', 'volumes']);
});

test('環境變數只有這幾個，都不是金鑰；builder 的裡面沒有別的容器的事', () => {
  const names = Object.fromEntries(Object.entries(compose.services).map(([name, service]) => [name, Object.keys(service.environment ?? {})]));
  assert.deepEqual(names, { prepare: [], tailscale: ['HOME', 'ISTOCK_NAME'], forward: ['HOME'], istock: ['HOME', 'TZ', 'ISTOCK_SOURCE', 'ISTOCK_REF', 'ISTOCK_API', 'ISTOCK_TAR', 'ISTOCK_BOOT_WAIT'], builder: ['HOME', 'ISTOCK_TAR'] });
  const { istock, builder } = compose.services;
  assert.equal(istock.environment.ISTOCK_SOURCE, 'sinopac');
  assert.equal(compose.services.tailscale.environment.ISTOCK_NAME, 'istock-server');
  assert.equal(istock.environment.ISTOCK_API, 'https://api.github.com/repos/kuohappiness/istock');
  assert.equal(istock.environment.ISTOCK_TAR, 'https://codeload.github.com/kuohappiness/istock/tar.gz');
  assert.equal(builder.environment.ISTOCK_TAR, istock.environment.ISTOCK_TAR);
});

test('放進去的程式：和來源一字不差，每一支都用到了，語法沒有錯', { skip: process.platform === 'win32' }, () => {
  const embedded = Object.values(compose.services).flatMap((service) => [...service.entrypoint, ...(service.healthcheck?.test ?? [])]).filter((part) => part.includes('\n')).map((part) => part.replaceAll('$$', '$'));
  for (const name of readdirSync(START)) {
    const source = readFileSync(new URL(name, START), 'utf8').trimEnd();
    assert.ok(embedded.includes(source), `${name} 沒有放進去`);
    const shell = name === 'pid1.sh' || name === 'builder.sh' ? 'bash' : 'sh';
    const run = name.endsWith('.sh') ? spawnSync(shell, ['-n', fileURLToPath(new URL(name, START))], { encoding: 'utf8' }) : spawnSync(process.execPath, ['--check', fileURLToPath(new URL(name, START))], { encoding: 'utf8' });
    assert.equal(run.status, 0, `${name}：${run.stderr}`);
  }
  // 沒有放進任何檔裡沒有的程式。
  const sources = new Set(readdirSync(START).map((name) => readFileSync(new URL(name, START), 'utf8').trimEnd()));
  for (const part of embedded) assert.ok(sources.has(part));
});

test('寫死的程式叫得到 repo 裡的兩支：這兩個路徑不能搬，已經裝好的主機照舊的 compose 檔找', () => {
  const start = (name) => readFileSync(new URL(name, START), 'utf8');
  assert.deepEqual(/"\/app\/versions\/\$version\/([^"]+)"/.exec(start('pid1.sh'))[1], 'apps/server/src/platform/linux/manager/main.ts');
  assert.ok(start('builder.mjs').includes("['installer/linux/build.mjs', '--commit', commit, '--cache', '/build/cache', '--out', '/build/web.tmp']"));
  for (const path of ['apps/server/src/platform/linux/manager/main.ts', 'installer/linux/build.mjs']) assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), path);
});

test('Node 的版本和 tools/toolchain.json 一樣', () => {
  const { node } = JSON.parse(readFileSync(new URL('../tools/toolchain.json', import.meta.url), 'utf8'));
  assert.ok(IMAGES.NODE_IMAGE.startsWith(`node:${node.version}-`));
});
