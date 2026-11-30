// 印出 `tailscale serve status --json` 的欄位結構：只有欄位名稱與型別，不含任何值（骨架第 4 段的 Funnel 檢查照它寫）。
// 用法：node tools/probes/device/serve-shape.mjs           （執行電腦上的 tailscale）
//       node tools/probes/device/serve-shape.mjs --stdin   （從標準輸入讀 JSON，測試用）
// - Tailscale 的欄位名稱是大寫開頭的英文（TCP、Web、AllowFunnel），照印。其餘的鍵（主機名稱:埠、埠號、路徑、session 代碼）
//   一律換成 <主機:埠>、<埠>、<路徑>、<鍵>：鍵本身就帶著私人網路的網址。
// - 值只印型別（string、number、boolean、null）；同一層的動態鍵合併成一個。
// - 出錯時只印錯誤代碼，不印路徑與 tailscale 的輸出。
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Tailscale 的欄位名稱都很短（最長的十幾個字）；設上限，很長的鍵不當成欄位照印。
const FIELD = /^[A-Z][A-Za-z0-9]{0,31}$/;

/** 動態的鍵換成的標籤。 */
export function keyLabel(key) {
  if (FIELD.test(key)) return key;
  if (/^\d+$/.test(key)) return '<埠>';
  if (/^\[?[^\s/]+\]?:\d+$/.test(key)) return '<主機:埠>';
  if (key.startsWith('/')) return '<路徑>';
  return '<鍵>';
}

function typeName(value) {
  if (value === null) return 'null';
  return typeof value;
}

/** 兩個結構合併：同名的鍵遞迴合併，型別不同時寫成「a | b」。 */
function merge(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const objectA = a && typeof a === 'object' && !Array.isArray(a);
  const objectB = b && typeof b === 'object' && !Array.isArray(b);
  if (objectA && objectB) {
    const out = { ...a };
    for (const [key, value] of Object.entries(b)) out[key] = merge(out[key], value);
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) return [merge(a[0], b[0])].filter((item) => item !== undefined);
  if (typeof a === 'string' && typeof b === 'string') {
    const parts = new Set([...a.split(' | '), ...b.split(' | ')]);
    return [...parts].sort().join(' | ');
  }
  return 'mixed';
}

/** 一個 JSON 值的結構。 */
export function shapeOf(value) {
  if (Array.isArray(value)) {
    let item;
    for (const element of value) item = merge(item, shapeOf(element));
    return item === undefined ? [] : [item];
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      const label = keyLabel(key);
      out[label] = merge(out[label], shapeOf(child));
    }
    return out;
  }
  return typeName(value);
}

function main(argv) {
  let text;
  if (argv.includes('--stdin')) text = readFileSync(0, 'utf8');
  else {
    const result = spawnSync('tailscale', ['serve', 'status', '--json'], { encoding: 'utf8', windowsHide: true });
    if (result.error) {
      console.error(`執行 tailscale 失敗（${result.error.code ?? '不明的錯誤'}）：確認 Tailscale 裝好、tailscale 指令找得到`);
      return 1;
    }
    if (result.status !== 0) {
      console.error(`tailscale serve status --json 以 ${result.status} 結束（輸出不印，可能帶著網址）`);
      return 1;
    }
    text = result.stdout;
  }
  let parsed;
  try {
    parsed = text.trim() === '' ? {} : JSON.parse(text);
  } catch {
    console.error('讀不懂 tailscale 的輸出（不是 JSON）');
    return 1;
  }
  console.log(JSON.stringify(shapeOf(parsed), null, 2));
  return 0;
}

/** 是不是直接執行這個檔：兩邊都換成真正的路徑再比（經符號連結或 junction 執行時也認得，和 repo 其他工具同一個寫法）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
