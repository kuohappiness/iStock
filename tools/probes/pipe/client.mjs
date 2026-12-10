// W1 探針：連同一個具名管道好幾次，數第一行是 "server"（測試伺服器）還是 "other"（別的帳號建的實例）。印一行 JSON。
import { connect } from 'node:net';

const [name, tries = '10'] = process.argv.slice(2);
const once = () => new Promise((resolve) => {
  const socket = connect(name);
  let text = '';
  const done = (what) => { clearTimeout(timer); socket.destroy(); resolve(what); };
  const timer = setTimeout(() => done('timeout'), 3000);
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => { text += chunk; if (text.includes('\n')) done(text.trim() === 'server' ? 'server' : text.trim() === 'other' ? 'other' : 'unknown'); });
  socket.on('error', (error) => done(`error:${error.code ?? 'unknown'}`));
});
const counts = {};
for (let i = 0; i < Number(tries); i++) {
  const what = await once();
  counts[what] = (counts[what] ?? 0) + 1;
}
console.log(JSON.stringify(counts));
