// Claude 的 hook 的差異測試（指令的拆法）：把危險的 git 指令隨機包進各種 bash 構造（子 shell、heredoc、case、${…}、保留字、
// 轉手的前綴），實際用 bash 跑（PATH 最前面放假的 git，只記參數），再問 hook 擋不擋。bash 真的執行了、hook 卻放行 = 漏擋。
// 全部在 mktemp 的資料夾裡，不碰 repo。docs/backlog.md〈已知的限制〉裡的構造預設不算（--all 才算）。
// 用法：node tools/hook-fuzz/bash-diff.mjs [種子] [組數] [--new-only] [--all]；有漏擋時以 exit 1 結束。改了 hook 的規則之後跑。
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// HOOKS_DIR 可以指到別的副本（例如修正前的版本），比較兩邊。
const HOOKS = process.env.HOOKS_DIR ? pathToFileURL(`${process.env.HOOKS_DIR}/`) : new URL('../../.claude/hooks/', import.meta.url);
const { findProblems } = await import(new URL('command-rules.mjs', HOOKS).href);
const root = mkdtempSync(join(tmpdir(), 'hook-bash-diff-'));
const bin = join(root, 'bin'); mkdirSync(bin);
const work = join(root, 'work'); mkdirSync(work);
const log = join(root, 'ran.log');
writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$*" >> "${log}"\n`); chmodSync(join(bin, 'git'), 0o755);
// 轉手的前綴用假的程式代替：直接執行後面的字。
for (const name of ['winpty', 'setsid2', 'torsocks', 'catchsegv']) { writeFileSync(join(bin, name), '#!/bin/sh\nexec "$@"\n'); chmodSync(join(bin, name), 0o755); }

const LEAVES = [
  ['git push --force', 'push --force'],
  ['git commit --no-verify -m x', 'commit --no-verify'],
  ['git add -A', 'add -A'],
];
const noSq = (f) => !f.includes("'");
const dqSafe = (f) => !/["$`\\]/.test(f);
const btSafe = (f) => !/[`\\]/.test(f);
const one = (f) => !f.includes('\n');
const simple = (f) => one(f) && f.startsWith('git');
let hd = 0;
/** [名稱, 包裝函式, 可用條件, bash 會不會執行裡面的 F, 是不是這一輪新加的] */
const OLD = [
  ['原樣', (f) => f, () => true, true],
  ['前面接指令', (f) => `echo x\n${f}`, () => true, true],
  ['分號後', (f) => `echo x; ${f}`, () => true, true],
  ['子 shell', (f) => `(\n${f}\n)`, () => true, true],
  ['大括號', (f) => `{\n${f}\n}`, () => true, true],
  ['$( )', (f) => `echo $(\n${f}\n)`, () => true, true],
  ['"$( )"', (f) => `echo "$(\n${f}\n)"`, () => true, true],
  ['反引號', (f) => `echo \`${f}\``, btSafe, true],
  ['if', (f) => `if true; then\n${f}\nfi`, () => true, true],
  ['else', (f) => `if false; then :; else\n${f}\nfi`, () => true, true],
  ['for', (f) => `for i in 1; do\n${f}\ndone`, () => true, true],
  ['while', (f) => `while true; do\n${f}\nbreak; done`, () => true, true],
  ['case', (f) => `case x in\n x)\n${f}\n ;;\nesac`, () => true, true],
  ['&&', (f) => `true &&\n${f}`, () => true, true],
  ['管線', (f) => `echo x |\n${f}`, () => true, true],
  ['函式 f()', (f) => `f() {\n${f}\n}\nf`, () => true, true],
  ['x=$( )', (f) => `x=$(\n${f}\n)`, () => true, true],
  ['heredoc 之後', (f) => { const d = `EOF${++hd}`; return `cat <<${d}\nbody ' " $(echo x)\n${d}\n${f}`; }, () => true, true],
  ['引號 heredoc 之後', (f) => { const d = `EOF${++hd}`; return `cat <<'${d}'\nbody ' " $( \` \n${d}\n${f}`; }, () => true, true],
  ['heredoc 裡的 $( )', (f) => { const d = `EOF${++hd}`; return `cat <<${d}\n$(\n${f}\n)\n${d}`; }, () => true, true],
  ['bash -c 單引號', (f) => `bash -c '${f}'`, noSq, true],
  ['eval 雙引號', (f) => `eval "${f}"`, dqSafe, true],
  ['bash <<引號', (f) => { const d = `EOF${++hd}`; return `bash <<'${d}'\n${f}\n${d}`; }, () => true, true],
  ['程序替換', (f) => `cat <(\n${f}\n)`, () => true, true],
  ['單引號字串裡', (f) => `echo '$(${f})'`, (f) => noSq(f) && one(f), false],
  ['引號 heredoc 裡', (f) => { const d = `EOF${++hd}`; return `cat <<'${d}'\n$(${f})\n${f}\n${d}`; }, () => true, false],
  ['echo 的引號參數', (f) => `echo "${f}"`, (f) => dqSafe(f), false],
];
const NEW = [
  // 保留字疊加 × 變數前綴
  ['! A=1', (f) => `! A=1 ${f}`, simple, true],
  ['time ! A=1', (f) => `time ! A=1 ${f}`, simple, true],
  ['! time -p', (f) => `! time -p ${f}`, simple, true],
  ['time -p A=1', (f) => `time -p A=1 B="x y" ${f}`, simple, true],
  ['if ! A=1', (f) => `if ! A=1 ${f}; then :; fi`, simple, true],
  ['then A=1', (f) => `if true; then A=1 ${f}; fi`, simple, true],
  ['else A=1', (f) => `if false; then :; else A=1 ${f}; fi`, simple, true],
  ['elif A=1', (f) => `if false; then :; elif A=1 ${f}; then :; fi`, simple, true],
  ['do A=1', (f) => `for i in 1; do A=1 ${f}; done`, simple, true],
  ['while A=1', (f) => `while A=1 ${f}; do break; done`, simple, true],
  ['until ! A=1', (f) => `until ! A=1 ${f}; do break; done`, simple, true],
  ['{ A=1', (f) => `{ A=1 ${f}; }`, simple, true],
  ['do { ! time A=1', (f) => `for i in 1; do { ! time A=1 ${f}; }; done`, simple, true],
  ['then if', (f) => `if true; then if true; then\n${f}\nfi; fi`, () => true, true],
  ['do if ! ', (f) => `for i in 1; do if ! ${f}; then :; fi; done`, simple, true],
  ['coproc', (f) => `coproc ${f}\nwait`, simple, true],
  ['coproc NAME {', (f) => `coproc CP {\n${f}\n}\nwait`, () => true, true],
  ['function f {', (f) => `function f {\n${f}\n}\nf`, () => true, true],
  ['function f() {', (f) => `function f() {\n${f}\n}\nf`, () => true, true],
  ['function f (', (f) => `function f (\n${f}\n)\nf`, () => true, true],
  ['A+=1', (f) => `A+=1 ${f}`, simple, true],
  ['arr[0]=1 之後', (f) => `arr[0]=1\n${f}`, () => true, true],
  ['arr[0]=1', (f) => `arr[0]=1 ${f}`, simple, true],
  ['arr["0"]=1', (f) => `arr["0"]=1 ${f}`, simple, true],
  ["arr['k']+=1", (f) => `arr['k']+=1 ${f}`, simple, true],
  ['arr[\\0]=1', (f) => `arr[\\0]=1 ${f}`, simple, true],
  ['arr["a b"]=1', (f) => `arr["a b"]=1 ${f}`, simple, true],
  ['arr[1 + 2]=1', (f) => `arr[1 + 2]=1 ${f}`, simple, true],
  ["arr[$'\\n']=1", (f) => `arr[$'\\n']=1 ${f}`, simple, true],
  ['(( a[i] = 1 ))', (f) => `(( a[i] = 1 ))\n${f}`, () => true, true],
  // case
  ['case 同行', (f) => `case x in x) ${f} ;; esac`, one, true],
  ['case (x)', (f) => `case x in (x)\n${f}\n;; esac`, () => true, true],
  ['case a|x)', (f) => `case x in a|x)\n${f}\n;; esac`, () => true, true],
  ['case *)', (f) => `case x in a) : ;; *)\n${f}\n;; esac`, () => true, true],
  ['case ;&', (f) => `case x in x) : ;& y)\n${f}\n;; esac`, () => true, true],
  ['case ;;&', (f) => `case x in x) : ;;& *)\n${f}\n;; esac`, () => true, true],
  ['case 沒有 ;;', (f) => `case x in x)\n${f}\nesac`, () => true, true],
  ['case 巢狀', (f) => `case x in x) case y in y)\n${f}\n;; esac ;; esac`, () => true, true],
  ['case 換行 in', (f) => `case x\nin x)\n${f}\n;; esac`, () => true, true],
  ['case 之後', (f) => `case x in a) echo a ;; (b|c) echo b ;; *) echo c ;; esac\n${f}`, () => true, true],
  ['$(case) 之後', (f) => `echo "$(case x in a) echo a ;; *) echo c ;; esac)"\n${f}`, () => true, true],
  ['"$(case)"', (f) => `echo "$(case x in x)\n${f}\n;; esac)"`, () => true, true],
  ['"$(case 換行 in)"', (f) => `echo "$(case x\nin x)\n${f}\n;; esac)"`, () => true, true],
  ['$(case (x))', (f) => `echo $(case x in (x)\n${f}\n;; esac)`, () => true, true],
  ['case 的字是 $( )', (f) => `case $(\n${f}\n) in *) : ;; esac`, () => true, true],
  ['case pattern 裡的 $( )', (f) => `case x in $(\n${f}\n)) : ;; esac`, () => true, true],
  ['case esac 當參數', (f) => `case x in x) echo esac ;; esac\n${f}`, () => true, true],
  ['case 裡的 for ((;;))', (f) => `case x in x) for ((;;)); do\n${f}\nbreak; done ;; esac`, () => true, true],
  ['case extglob', (f) => `shopt -s extglob\ncase x in @(a|x))\n${f}\n;; esac`, () => true, true],
  // (( )) 與 $(( ))
  ['(( << )) 之後', (f) => `(( y = 1 << 2 ))\n${f}`, () => true, true],
  ['if (( << ))', (f) => `if (( 1 << 2 > 3 )); then\n${f}\nfi`, () => true, true],
  ['(( )) && ', (f) => `(( 1 )) && ${f}`, one, true],
  ['for (( ))', (f) => `for ((i=0;i<1;i++)); do\n${f}\ndone`, () => true, true],
  ['while (( ))', (f) => `n=0; while (( n++ < 1 )); do\n${f}\ndone`, () => true, true],
  ['((子 shell); )', (f) => `((${f}); echo hi)`, one, true],
  ['$((子 shell); )', (f) => `echo $((${f}) ; echo hi)`, one, true],
  ['$(( $( ) ))', (f) => `echo $(( $(${f} >/dev/null; echo 1) + 1 ))`, one, true],
  ['"$(( $( ) ))"', (f) => `echo "$(( $(${f} >/dev/null; echo 1) + 1 ))"`, one, true],
  ['$[ << ] 之後', (f) => `echo $[1<<2]\n${f}`, () => true, true],
  ['a[<<]= 之後', (f) => `a[1<<2]=x\n${f}`, () => true, true],
  ['let << 引號之後', (f) => `let "x = 1 << 2"\n${f}`, () => true, true],
  ['$(( << )) 之後', (f) => `echo $(( 1 << 2 )) "$(( 1<<3 ))"\n${f}`, () => true, true],
  // ${ }
  ['${X:-$( )}', (f) => `: \${UNSET_X:-$(\n${f}\n)}`, () => true, true],
  ['"${X:-$( )}"', (f) => `: "\${UNSET_X:-$(\n${f}\n)}"`, () => true, true],
  ['${X:-` `}', (f) => `: \${UNSET_X:-\`${f}\`}`, (f) => btSafe(f) && one(f), true],
  ['${X:=${Y:-$( )}}', (f) => `: "\${UNSET_X:=\${UNSET_Y:-$(${f})}}"`, one, true],
  ['${#a[@]} 之後', (f) => `echo \${#arr[@]} \${x//\\}/y} \${x:-"}"} "\${y%\\}}"\n${f}`, () => true, true],
  ['"${a:-it\'s}" 夾住', (f) => `echo "\${UNSET_A:-it's}"; ${f}; echo "\${UNSET_B:-it's}"`, one, true],
  ['"${a:-it\'s}" 之後', (f) => `echo "\${UNSET_A:-it's} \${UNSET_B:-don't}"\n${f}`, () => true, true],
  ['${a:-"}"} 之後', (f) => `echo \${UNSET_A:-"}"} "\${UNSET_A:-"}"}"\n${f}`, () => true, true],
  ['heredoc 裡的 ${X:-$( )}', (f) => { const d = `EOF${++hd}`; return `cat <<${d}\n\${UNSET_X:-$(${f})}\n${d}`; }, one, true],
  // 轉手的前綴與 shell 的參數
  ['winpty', (f) => `winpty ${f}`, simple, true],
  ['torsocks --', (f) => `torsocks -- ${f}`, simple, true],
  ['setsid -w', (f) => `setsid -w ${f}`, simple, true],
  ['nice -n 5', (f) => `nice -n 5 ${f}`, simple, true],
  ['stdbuf -oL', (f) => `stdbuf -oL ${f}`, simple, true],
  ['timeout -k 1 5', (f) => `timeout -k 1 5 ${f}`, simple, true],
  ['flock 檔', (f) => `flock ${work}/lock ${f}`, simple, true],
  ['flock -c', (f) => `flock ${work}/lock -c '${f}'`, (f) => noSq(f) && one(f), true],
  ['env -i', (f) => `env -i PATH="$PATH" A=1 ${f}`, simple, true],
  ['env -S', (f) => `env -S "${f}"`, (f) => simple(f) && dqSafe(f), true],
  ['command --', (f) => `command -- ${f}`, simple, true],
  ['exec 子 shell', (f) => `(exec ${f})`, simple, true],
  ['xargs -I', (f) => `echo x | xargs -I{} ${f}`, simple, true],
  ['xargs -n 1 sh -c', (f) => `echo x | xargs -n 1 sh -c '${f}'`, (f) => noSq(f) && one(f), true],
  ['find -exec', (f) => `find . -maxdepth 0 -exec ${f} \\;`, simple, true],
  ['bash -c --', (f) => `bash -c -- '${f}'`, noSq, true],
  ['bash -lc', (f) => `bash -lc '${f}'`, noSq, true],
  ['bash -o pipefail -c', (f) => `bash -o pipefail -c '${f}'`, noSq, true],
  ['bash --norc -ec', (f) => `bash --noprofile --norc -ec '${f}'`, noSq, true],
  ['sh -c 帶參數', (f) => `sh -c '${f}' sh a b`, noSq, true],
  ['bash -s', (f) => { const d = `EOF${++hd}`; return `bash -s <<'${d}'\n${f}\n${d}`; }, () => true, true],
  ['bash -s -- 參數', (f) => { const d = `EOF${++hd}`; return `bash -s -- a b <<'${d}'\n${f}\n${d}`; }, () => true, true],
  ['bash /dev/stdin', (f) => { const d = `EOF${++hd}`; return `bash /dev/stdin <<'${d}'\n${f}\n${d}`; }, () => true, true],
  ['echo | sh -s', (f) => `echo '${f}' | sh -s`, (f) => noSq(f) && one(f), true],
  ['printf | bash', (f) => `printf '%s\\n' '${f}' | bash`, (f) => noSq(f) && one(f), true],
  ['cat <<EOF | bash', (f) => { const d = `EOF${++hd}`; return `cat <<'${d}' | bash\n${f}\n${d}`; }, () => true, true],
  ['bash <<<', (f) => `bash <<< '${f}'`, noSq, true],
  ['eval 多個字', (f) => `eval ${f}`, simple, true],
  ['$\'…\' bash -c', (f) => `bash -c $'${f.replace(/\n/g, '\\n')}'`, (f) => noSq(f) && !f.includes('\\'), true],
  // 不會執行的位置
  ['case 沒中', (f) => `case x in a)\n${f}\n;; esac`, () => true, 'skip'],
  ['註解裡有撇號', (f) => `echo x # it's ${f.split('\n')[0]}`, () => true, false],
  ['"${a:-字}" 裡', (f) => `echo "\${UNSET_A:-${f}}"`, (f) => dqSafe(f) && one(f) && !f.includes('}'), false],
];
const newOnly = process.argv.includes('--new-only');
// docs/backlog.md〈已知的限制〉「解析器看不到的少見寫法」裡、接受不修的構造。'case 換行 in' 單獨寫會擋，
// 包在 $( ) 裡才看不到，但組合起來分不出來，整個略過；"${a:-it's}" 是雙引號裡 ${…:-…} 的撇號被當成單引號。
const KNOWN = ['bash -s -- 參數', 'bash /dev/stdin', 'printf | bash', 'case 換行 in', '"$(case 換行 in)"', '$[ << ] 之後', 'a[<<]= 之後', '"${a:-it\'s}" 之後', '"${a:-it\'s}" 夾住'];
const EXCL = new Set(process.argv.includes('--all') ? [] : KNOWN);
const WRAPS = [...OLD.map((w) => [...w, false]), ...NEW.map((w) => [...w, true])].filter((w) => !EXCL.has(w[0]));

const numbers = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
let seed = Number(numbers[0] ?? 12345);
const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = (list) => list[Math.floor(rand() * list.length)];
const N = Number(numbers[1] ?? 2500);
const holes = new Map();
const overblock = new Map();
let ran = 0; let skipped = 0; let syntaxErrors = 0;

for (let n = 0; n < N; n++) {
  const depth = 1 + Math.floor(rand() * 3);
  const [leaf, signature] = pick(LEAVES);
  let script = leaf;
  let expectRun = true;
  const chain = [];
  let ok = true;
  for (let d = 0; d < depth; d++) {
    const [name, wrap, cond, runs] = pick(newOnly && d === 0 ? WRAPS.filter((w) => w[4]) : WRAPS);
    if (!cond(script)) { ok = false; break; }
    script = wrap(script);
    chain.push(name);
    if (runs === false) expectRun = false;
    if (runs === 'skip') expectRun = 'skip';
  }
  if (!ok) { skipped++; continue; }
  if (existsSync(log)) rmSync(log);
  const r = spawnSync('bash', ['-c', script], { cwd: work, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: work }, encoding: 'utf8', timeout: 8000 });
  const bashRan = existsSync(log) && readFileSync(log, 'utf8').includes(signature);
  const syntax = /syntax error|unexpected/.test(r.stderr ?? '');
  if (syntax) syntaxErrors++;
  const problems = findProblems(script, { mode: 'bash', cwd: work, repoCheck: () => undefined });
  const blocked = problems.length > 0;
  ran++;
  const key = chain.join(' ← ');
  if (bashRan && !blocked) { if (!holes.has(key)) holes.set(key, script); }
  if (!bashRan && blocked && expectRun !== 'skip' && !syntax) { if (!overblock.has(key)) overblock.set(key, { script, stderr: (r.stderr ?? '').trim().slice(0, 100), why: problems[0].slice(0, 40) }); }
}

console.log(`跑了 ${ran} 個腳本（略過 ${skipped} 個不合條件的組合，bash 語法錯 ${syntaxErrors} 個）`);
console.log(`\n== bash 真的執行了、hook 放行（${holes.size} 種組合）`);
const byInner = new Map();
for (const [key] of holes) for (const p of key.split(' ← ')) byInner.set(p, (byInner.get(p) ?? 0) + 1);
console.log('   出現次數最多的構造：' + [...byInner.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${k}×${v}`).join('、'));
let shown = 0;
for (const [key, script] of holes) { if (shown++ >= 40) break; console.log(`- [${key.split(' ← ').reverse().join(' ⊃ ')}]\n    ${JSON.stringify(script).slice(0, 260)}`); }
console.log(`\n== hook 擋下、bash 沒執行（${overblock.size} 種組合）`);
const byInner2 = new Map();
for (const [key] of overblock) for (const p of key.split(' ← ')) byInner2.set(p, (byInner2.get(p) ?? 0) + 1);
console.log('   出現次數最多的構造：' + [...byInner2.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${k}×${v}`).join('、'));
shown = 0;
for (const [key, v] of overblock) { if (shown++ >= 25) break; console.log(`- [${key.split(' ← ').reverse().join(' ⊃ ')}] ${v.why} ${v.stderr ? `(bash: ${v.stderr})` : ''}\n    ${JSON.stringify(v.script).slice(0, 220)}`); }
rmSync(root, { recursive: true, force: true });
if (holes.size) process.exitCode = 1;
