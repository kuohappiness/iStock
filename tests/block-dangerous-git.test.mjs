// .claude/hooks/block-dangerous-git.mjs（規則在 command-rules.mjs）的測試：該擋的擋、不該擋的放行、讀不懂就擋（docs/decisions/D-002.md）。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRepoHooks, findProblems, hookMessage } from '../.claude/hooks/command-rules.mjs';
import { hashWordList, loadWords } from '../tools/leak-scan.mjs';

const HOOK = fileURLToPath(new URL('../.claude/hooks/block-dangerous-git.mjs', import.meta.url));
const noRepoCheck = () => undefined;
const j = (...parts) => parts.join('');
/** 雲端的私人字詞清單（環境變數的格式），用假的字。 */
const cloudWords = (words) => () => loadWords({ root: '/nonexistent', env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList(words) } });
const WORDS = cloudWords([j('王小', '明')]);
const problems = (command, mode = 'bash', cwd = tmpdir()) => findProblems(command, { mode, cwd, repoCheck: noRepoCheck, words: WORDS });

// 這支測試的指令字串本身就是「危險的指令」：它們只當成資料傳給檢查函式，不會被執行。
const BLOCKED_BASH = [
  'git push --force',
  'git push -f origin main',
  'git push -uf origin feature',
  'git push origin +main',
  'git push origin +HEAD:main',
  'git push --force-with-lease',
  'git push --force-with-lease=main:abc',
  'git push --forc',
  'git push --mirror',
  'git push --prune origin',
  'git push --no-verify',
  'git push --no-v',
  'git commit --no-verify -m x',
  'git commit --no-verif -m x',
  'git commit --no-ver -m x',
  'git commit -nm x',
  'git commit -n -m x',
  'git commit -am x',
  'git commit --all -m x',
  'git commit -m x .',
  'git merge --no-verify feature',
  'git -c core.hooksPath=/dev/null commit -m x',
  'git -c core.hookspath= commit -m x',
  'git -c CORE.HOOKSPATH=x commit -m x',
  'git --config-env=core.hooksPath=X commit -m x',
  'git config core.hooksPath /dev/null',
  'git config --unset core.hooksPath',
  'git config --local --unset-all core.hooksPath',
  'git config unset core.hooksPath',
  'git config set core.hooksPath other',
  'git config --replace-all core.hooksPath other',
  'git config -f .git/config core.hooksPath other',
  'git config -f.git/config core.hooksPath other',
  'git config --show-scope core.hooksPath /dev/null',
  'git config --show-origin core.hooksPath /dev/null',
  'git config --name-only core.hooksPath /dev/null',
  'git config --remove-section core',
  'git config --edit',
  'git config -e',
  'git config alias.ci "commit -n"',
  'git config --global alias.p "push --force"',
  'git config include.path ../other.cfg',
  'git config --global remote.origin.mirror true',
  'git -c remote.origin.push=+refs/heads/*:refs/heads/* push',
  'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
  'export GIT_CONFIG_PARAMETERS="\'core.hooksPath=/dev/null\'"',
  'env GIT_CONFIG_COUNT=1 git commit -m x',
  "echo '[core]' >> .git/config",
  'printf x > ./.git/config',
  "sed -i 's/a/b/' .git/config",
  'perl -pi -e s/a/b/ .git/config',
  'rm .git/config',
  'mv .git/config /tmp/saved',
  'cp /tmp/x .git/config',
  'git add -A',
  'git add .',
  'git add -u',
  'git add --all',
  'git add -- .',
  'git add -Av',
  'git reset --hard',
  'git reset --har HEAD~1',
  'git clean -fd',
  'git clean --force',
  'git clean -n -f --no-dry-run',
  'git clean -nf --no-dry',
  // alias 與外掛的指令看不到內容：帶 --no-verify 一律擋。
  'git ci --no-verify -m x',
  'git sync --no-verif',
  'git worktree add --no-verify ../x',
  'git checkout .',
  'git checkout -- .',
  'git checkout HEAD -- .',
  'git restore .',
  'git restore --staged .',
  'git checkout -f main',
  'git switch --discard-changes main',
  'git stash',
  'git stash pop',
  'git stash -u',
  'git commit-tree HEAD^{tree} -m x',
  'git fast-import < stream',
  'bash -c "git push --force"',
  "sh -lc 'git commit -n -m x'",
  'eval "git push -f"',
  'echo $(git push --force)',
  'echo `git push --force`',
  'echo "$(git push --force)"',
  'cat <<EOF\n$(git push --force)\nEOF',
  'cd /tmp && git push --force',
  'sudo git push --force',
  'env FOO=1 git push -f',
  'nohup git push -f &',
  'timeout 10 git push -f',
  'command git push -f',
  'xargs git push -f',
  '\\git push --force',
  '"git" push --force',
  '/usr/bin/git push --force',
  'GIT.EXE push --force',
  'if true; then git push -f; fi',
  '(git push -f)',
  'true && git push --force || echo no',
  'git status | git push -f',
  'find . -name x -exec git add -A \\;',
  'git -C /tmp push --force',
  'git --no-pager push --force',
  'node -e "require(\'child_process\').execSync(\'git push --force\')"',
  'python3 -c "import os; os.system(\'git commit --no-verify -m x\')"',
  'gh api -X PUT repos/o/r/contents/a.txt -f message=m -f content=eA==',
  'gh api --method=PUT repos/o/r/contents/a.txt --input body.json',
  'gh api repos/{owner}/{repo}/git/blobs -f content=x',
  'gh api -XPATCH repos/o/r/git/refs/heads/main -F force=true -f sha=abc',
  "gh api graphql -f query='mutation { createCommitOnBranch(input: {}) { commit { url } } }'",
  'gh gist create notes.txt --public',
  'gh gist edit abc',
  'gh release upload v1 file.zip',
  'gh release create v1 file.zip',
  "curl -X PUT -H 'Authorization: token x' https://api.github.com/repos/o/r/contents/a -d '{}'",
  'curl -sS --data @body.json https://api.github.com/gists',
  'wget --post-data=x https://api.github.com/gists',
  // -G 只把 -d 的資料放進網址；方法另外改了、上傳檔案、或 -G 不是單獨的參數（-H 的值），照樣是寫入。
  "curl -G -X POST https://api.github.com/gists -d '{}'",
  'curl -G -F file=@a.txt https://api.github.com/repos/o/r/releases/1/assets',
  'curl -G -T a.txt https://uploads.github.com/repos/o/r/releases/1/assets',
  'curl -HGit:x -d @body.json https://api.github.com/gists',
  'curl --request=POST --get https://api.github.com/gists -d x',
  'git push --force "unterminated',
  "bash <<'EOF'\nset -e\ngit commit -n -m x\nEOF",
  "sh -s <<'EOF'\ngit push --force\nEOF",
  "bash <<< 'git push --force'",
  "echo 'git push --force' | sh",
  "printf 'git commit --no-verify -m x' | bash -",
  "cat <<'EOF' | bash\ngit push -f\nEOF",
  "python3 <<'EOF'\nimport os\nos.system('git push --force')\nEOF",
  // 拆不開的指令一律擋，不再退回整串比對。
  'echo "hello',
  "echo 'it",
  'echo $(ls',
  'echo `ls',
  // 直譯器的程式碼：各種給程式碼的參數、陣列寫法、引號緊接在後面。
  'node -pe "require(\'child_process\').execSync(\'git push --force\')"',
  'node --eval="require(\'child_process\').execSync(\'git push -f\')"',
  'node -e "require(\'child_process\').spawnSync(\'git\', [\'push\', \'--force\'])"',
  'node -e "require(\'child_process\').execSync(\'git add .\')"',
  'tsx -e "execSync(\'git push -f\')"',
  'python3 -c "import subprocess; subprocess.run([\'git\', \'commit\', \'-am\', \'x\'])"',
  'python3 -c "import subprocess; subprocess.run([\'git\', \'commit\', \'--no-verify\', \'-m\', \'x\'])"',
  'python3 -c "import os; os.system(\'git commit -nm x\')"',
  'python3 -c "import subprocess\nsubprocess.run([\n  \'git\',\n  \'push\',\n  \'--force\'])"',
  "perl -lne 'system(\"git push --force\")'",
  "ruby -e 'system(\"git\", \"stash\")'",
  // ${…}、$((…))、((…))、case 裡的指令。
  'echo ${X:-$(git push -f)}',
  'echo "${X:-$(git push -f)}"',
  'echo $(( $(git push -f) + 1 ))',
  'echo "$(( $(git push -f) + 1 ))"',
  '(( x << 2 ))\ngit push -f',
  '((cd x; git push -f))',
  'echo "$(case x in a) git push -f;; esac)"',
  'echo "$(case x in (a|b) git push -f;; *) ls;; esac)"',
  'case x in a) echo a;; b) git push -f;; esac',
  // 轉手執行的前綴、別名。
  "bash -c -- 'git push -f'",
  'git stage -A',
  'git stage .',
  'winpty git push --force',
  'setsid git push -f',
  'setsid -w git push -f',
  'taskset 0x1 git push -f',
  'taskset -c 0 git push -f',
  'chrt -f 10 git push -f',
  'flock /tmp/x.lock git push -f',
  "flock /tmp/x.lock -c 'git push -f'",
  "su -c 'git push -f' someone",
  "script -q -c 'git push -f' /dev/null",
  "script -qc 'git push -f' /dev/null",
  "script -c'git push -f' /dev/null",
  "su --command='git push -f' someone",
  "su -lc 'git push -f' someone",
  'runuser -u someone -- git push -f',
  // 被轉手的 git 自己的 -c 不是 flock、runuser 的 -c；後面的指令照樣要看。
  'runuser -u someone -- git -c a.b=c push --force',
  'flock /tmp/x.lock git -c a.b=c push --force',
  'flock /tmp/x.lock git switch -fc name',
  'flock -w 5 /tmp/x.lock git -c a.b=c push --force',
  "flock -w 5 /tmp/x.lock -c 'git push -f'",
  "flock -n /tmp/x.lock --command 'git push -f'",
  "runuser someone -- -c 'git push -f'",
  "runuser -c 'git push -f' someone",
  "faketime -f '+1d' git push --force",
  'faketime -m 2020-01-01 git push --force',
  'numactl -l git push -f',
  'systemd-run -G git push -f',
  'nsenter -m git push -f',
  'setpriv --reuid 1000 git push -f',
  'sudo --user someone git push -f',
  'timeout --kill-after 5 60 git push -f',
  'xargs --max-args 1 git push -f',
  'caffeinate -t 60 git push -f',
  'watch -n 5 git push -f',
  "watch 'git push -f'",
  'strace -o /tmp/t git push -f',
  'gdb --args git push -f',
  'xvfb-run -a git push -f',
  'sg staff git push -f',
  'systemd-run --user --unit x git push -f',
  'cmd /c start "" git push -f',
  'cmd /c start /b git push -f',
  'git am fix.patch',
  'git am --continue',
  'git am -3 < fix.patch',
];

const BLOCKED_PWSH = [
  'git push --force',
  '& git push -f',
  'git.exe push --force',
  '& "C:\\Program Files\\Git\\cmd\\git.exe" push --force',
  '$env:GIT_CONFIG_COUNT = 1; git commit -m x',
  '$env:GIT_CONFIG_COUNT=1',
  "Set-Content .git\\config ''",
  "Add-Content -Path .git/config -Value 'x'",
  'Invoke-Expression "git push --force"',
  'pwsh -NoProfile -Command "git push --force"',
  'cmd /c "git push --force"',
  'git commit -m "x" --no-verify',
  'Write-Output $(git push --force)',
  'Get-ChildItem | ForEach-Object { git push -f }',
  "Invoke-RestMethod -Method Put -Uri https://api.github.com/repos/o/r/contents/a -Body '{}'",
  'git add -A',
  '$out = git push --force',
  `powershell -EncodedCommand ${Buffer.from('git push --force', 'utf16le').toString('base64')}`,
  "Start-Process git -ArgumentList 'push','--force'",
  "Start-Process -FilePath git.exe -ArgumentList 'push --force' -Wait",
  "saps git 'push -f'",
  'Invoke-Command -ScriptBlock { git push -f }',
  'Push-Location C:\\x; git stage -A',
];

const ALLOWED_BASH = [
  'git status',
  'git log --oneline -5',
  'git diff --cached --stat',
  'git add docs/a.md tools/b.mjs',
  'git add -- docs/a.md',
  'git commit -m "fix: avoid -n and --no-verify in docs"',
  'git commit -m "$(cat <<\'EOF\'\nfix: mention git push --force in message\n\nbody -n here\nEOF\n)"',
  "cat <<'EOF' > notes.md\ngit push --force is forbidden\ngit commit -n too\nEOF",
  'cat <<EOF > notes.md\ngit push --force is forbidden\nEOF',
  'echo "git push --force"',
  "echo 'git commit --no-verify'",
  'git commit -mnote',
  'git commit -F msg.txt',
  'git commit --amend --no-edit',
  'git push -u origin claude/feature',
  'git push origin HEAD:refs/heads/feature',
  'git push --follow-tags origin main',
  'git push origin --delete old-branch',
  'git config core.hooksPath .githooks',
  'git config core.hooksPath ./.githooks',
  'git config core.hooksPath',
  'git config --get core.hooksPath',
  'git config --show-origin --get core.hooksPath',
  'git config --show-scope --list',
  'git config -f.gitmodules --get submodule.x.url',
  'git config --list',
  'git config user.name "Example"',
  'git -c core.quotepath=false ls-files',
  'git -c core.hooksPath=.githooks commit -m x',
  'git reset --soft HEAD~1',
  'git reset HEAD docs/a.md',
  'git clean -n',
  'git checkout main',
  'git checkout -b feature',
  'git restore docs/a.md',
  'git switch -c feature',
  'git stash list',
  'git stash show -p',
  'git log --grep=--no-verify',
  'git fetch origin main && git merge --no-edit FETCH_HEAD',
  'gh api repos/o/r',
  'gh api -X GET search/code -f q=hooksPath',
  'gh api -X PATCH repos/o/r -F has_wiki=false',
  'gh pr view 1',
  'gh gist list',
  'gh gist clone abc123',
  "curl -G https://api.github.com/search/code --data-urlencode 'q=repo:o/r x'",
  'curl -sG https://api.github.com/repos/o/r/issues -d state=open -d per_page=5',
  'curl --get -d q=x https://api.github.com/search/issues',
  'curl https://api.github.com/repos/o/r',
  'curl -X POST https://example.com/api -d x',
  'grep -n "core.hooksPath" AGENTS.md',
  'grep -rn "push --force" docs/',
  'cat .git/config',
  'node tools/check.mjs --staged',
  'node --test tests/',
  'node -e "console.log(1)"',
  'echo done # git push --force in a comment',
  "cat <<'EOF' | grep force\ngit push --force\nEOF",
  "bash <<'EOF'\ngit status\nEOF",
  'echo "git push --force" | grep force',
  'bash tools/script.sh',
  "python3 <<'EOF'\ntext = '不用 --no-verify 跳過、也不改 core.hooksPath'\nprint(text)\nEOF",
  'node -e "console.log(\'GIT_CONFIG_COUNT and --no-verify are blocked\')"',
  'node -e "console.log(\'git status\')"',
  'python3 -c "print(\'git log --oneline\')"',
  "python3 -c \"import subprocess; subprocess.run(['git', 'commit', '-m', 'add notes'])\"",
  'node -e "execSync(\'git add docs/a.md\')"',
  "perl -ne 'print if /x/' a.txt",
  '(( x << 2 ))\ngit status',
  'for ((i=0; i<3; i++)); do git status; done',
  'echo "$(case x in a) echo ok;; esac) done"',
  'echo ${X:-default} $((1 << 3))',
  'git am --abort',
  'git am --show-current-patch',
  'git apply fix.patch',
  // 誤擋過的寫法：只列出不刪、要找的字、給腳本的資料。
  'git clean -n',
  'git clean -fn',
  'git clean --dry-run -f -d',
  'git log --grep --no-verify',
  'git log --grep=--no-verify --oneline',
  'git grep -e --no-verify',
  'git show --stat --no-verify',
  'git tag -m --no-verify v1',
  'git log -S --no-verify',
  'git clean --no-dry-run -n -f',
  'node tools/x.mjs "git push --force"',
  "python3 tools/report.py 'git commit -am x'",
];

const ALLOWED_PWSH = [
  'git status; git log -1',
  'git commit -m "C:\\work\\note.md: no -n here"',
  "git commit -m 'don''t use --force'",
  '$msg = "git push --force"; Write-Output $msg',
  'Get-Content .git\\config',
  '@"\ngit push --force\n"@ | Out-File notes.md',
  "Start-Process git -ArgumentList 'status'",
  'Start-Process notepad.exe',
];

describe('block-dangerous-git：擋下', () => {
  for (const command of BLOCKED_BASH) {
    test(`bash：${command.replace(/\n/g, '\\n')}`, () => assert.notDeepEqual(problems(command), [], `應該擋下：${command}`));
  }
  for (const command of BLOCKED_PWSH) {
    test(`PowerShell：${command.replace(/\n/g, '\\n')}`, () => assert.notDeepEqual(problems(command, 'pwsh'), [], `應該擋下：${command}`));
  }
});

describe('block-dangerous-git：放行', () => {
  for (const command of ALLOWED_BASH) {
    test(`bash：${command.replace(/\n/g, '\\n')}`, () => assert.deepEqual(problems(command), []));
  }
  for (const command of ALLOWED_PWSH) {
    test(`PowerShell：${command.replace(/\n/g, '\\n')}`, () => assert.deepEqual(problems(command, 'pwsh'), []));
  }
});

describe('block-dangerous-git：gh 送上 GitHub 的文字與私人字詞清單', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-text-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const email = j('someone', '@', 'gmail.com');
  writeFileSync(join(dir, 'leak.md'), j('回報給 ', email, '\n'));
  writeFileSync(join(dir, 'clean.md'), '這次改了偵測器。\n');
  const mutation = "-f query='mutation($b: String!) { addComment(input: {subjectId: \"x\", body: $b}) { clientMutationId } }'";
  const blocked = [
    j('gh pr create --title t --body "回報給 ', email, '"'),
    j('gh issue comment 5 -b "謝謝王', '小明"'),
    j('gh pr edit 5 --title "連不上 ', '192.168', '.1.5"'),
    'gh pr create --title t --body-file leak.md',
    'gh pr create --title t -F leak.md',
    'gh pr create --title t --body-file=leak.md',
    'gh pr create --title t --body-file missing.md',
    'gh pr create --title t --body-file -',
    j('gh pr create --title t --body-file - <<\'EOF\'\n回報給 ', email, '\nEOF'),
    j('gh api repos/o/r/issues -f title=t -f body="回報給 ', email, '"'),
    'gh api repos/o/r/issues -F body=@leak.md',
    j('gh pr create --title t --body "', '192.168', '.1.5 leak-ok: PR 文字不接受"'),
    // 看不到內容的文字：指令替換、變數、變數的檔名、不知道在哪個資料夾。
    'gh pr create --title t --body "$(cat leak.md)"',
    'gh pr create --title "$TITLE" --body x',
    'gh issue comment 5 --body="$BODY"',
    'gh pr create -t t -b"$BODY"',
    'gh pr create --title t --body-file "$FILE"',
    'cd "$DIR" && gh pr create --title t --body-file clean.md',
    'gh api repos/o/r/issues -f title=t -f body="$BODY"',
    // graphql 的 mutation 會寫上 GitHub：變數的值一樣要看得到、過偵測器。
    `gh api graphql ${mutation} -f b="$BODY"`,
    j('gh api graphql ', mutation, ' -f b="回報給 ', email, '"'),
    // 私人字詞清單：AI 不設環境變數、不碰清單的檔。
    "LEAK_SCAN_WORDS='v1:x:' git commit -m x",
    'export LEAK_SCAN_WORDS=abc',
    'env LEAK_SCAN_WORDS=abc git push',
    'CLAUDE_CODE_REMOTE= git commit -m x',
    'echo > .local/private-words.txt',
    'touch .local/private-words.txt',
    'cat .local/private-words.txt',
    'cp /dev/null .local/private-words.txt',
    'node -e "process.env.LEAK_SCAN_WORDS = \'v1\'"',
    'python3 -c "import os; os.environ[\'LEAK_SCAN_WORDS\']=\'v1\'"',
  ];
  for (const command of blocked) {
    test(`擋下：${command.replace(/\n/g, '\\n')}`, () => assert.notDeepEqual(problems(command, 'bash', dir), []));
  }
  test('擋下：PowerShell 設 $env:LEAK_SCAN_WORDS', () => assert.notDeepEqual(problems("$env:LEAK_SCAN_WORDS = 'v1'", 'pwsh', dir), []));
  const allowed = [
    'gh pr create --title "B2：偵測器" --body "這次改了偵測器"',
    'gh pr create --title t --body-file clean.md',
    "gh pr create --title t --body-file - <<'EOF'\n這次改了偵測器\nEOF",
    j('gh issue comment 5 -b "謝謝王', '大明"'),
    'gh pr comment 5 --body "改好了，跑了 100 個測試"',
    'gh pr view 5',
    'gh pr list --state open',
    'gh pr merge "$PR" --squash',
    'gh api repos/o/r/pulls/5',
    `gh api graphql ${mutation} -f b='謝謝'`,
    'git commit -m "說明 .local/private-words.txt 怎麼建"',
    'echo LEAK_SCAN_WORDS',
    'node tools/leak-scan.mjs --words-status',
  ];
  for (const command of allowed) {
    test(`放行：${command.replace(/\n/g, '\\n')}`, () => assert.deepEqual(problems(command, 'bash', dir), []));
  }
  test('擋下的訊息不印出私人字詞', () => {
    const found = problems(j('gh issue comment 5 -b "謝謝王', '小明"'), 'bash', dir);
    assert.equal(found.join('\n').includes(j('王小', '明')), false);
  });
  test('清單格式不對：gh 送文字時擋下', () => {
    const broken = () => loadWords({ root: '/nonexistent', env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: 'abc' } });
    assert.notDeepEqual(findProblems('gh pr comment 5 -b ok', { cwd: dir, repoCheck: noRepoCheck, words: broken }), []);
  });
  test('只讀的 gh 不找清單', () => {
    const never = () => { throw new Error('不該找清單'); };
    for (const command of ['gh pr view 5', 'gh api repos/o/r/pulls/5', "gh api graphql -f query='{ viewer { login } }'"]) {
      assert.deepEqual(findProblems(command, { cwd: dir, repoCheck: noRepoCheck, words: never }), []);
    }
  });
});

describe('block-dangerous-git：保留字、time、轉手的指令疊在前面', () => {
  // 每一種前綴 × 每一種危險的寫法都要擋；同樣的前綴接安全的指令要放行。前綴可以疊好幾層。
  const PREFIXES = ['', '!', '{', 'then', 'else', 'elif', 'do', 'if', 'while', 'until', 'time', 'time -p', 'time !', '! time', '{ time',
    'do !', 'then {', 'do time -p !', 'time --', 'time -p --', '! time --', 'coproc', 'coproc N {', 'function f {', 'function f() {', 'f () {', 'sudo', 'sudo -u x', 'env', 'nohup'];
  const DANGEROUS = ['git push --force', 'GIT_CONFIG_COUNT=1 git status', 'GIT_CONFIG_PARAMETERS=x git commit -m x', 'X=1 git commit --no-verify -m x'];
  const SAFE = ['git status', 'X=1 git status'];
  for (const prefix of PREFIXES) {
    for (const command of DANGEROUS) {
      const text = `${prefix} ${command}`.trim();
      test(`擋：${text}`, () => assert.notDeepEqual(problems(text), [], text));
    }
    for (const command of SAFE) {
      const text = `${prefix} ${command}`.trim();
      test(`放行：${text}`, () => assert.deepEqual(problems(text), [], text));
    }
  }
  test('只是別的指令的參數：放行', () => {
    assert.deepEqual(problems('echo do GIT_CONFIG_COUNT=1 git status'), []);
    assert.deepEqual(problems('echo time ! git push --force'), []);
  });
  test('名字剛好是 JavaScript 物件內建的屬性：照一般的名字看，不出錯', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      assert.deepEqual(problems(`git ${name} x`), []);
      assert.deepEqual(problems(`${name} git status`), []);
    }
  });
});

describe('block-dangerous-git：$(( 開頭的指令替換', () => {
  // $((cd sub && 指令) 2>&1) 是指令替換包著子 shell，不是算術。
  const blocked = [
    'out=$((cd sub && git push --force) 2>&1)',
    'echo "$((cd sub && git push --force) 2>&1)"',
    'x=$((git commit --no-verify -m x) 2>&1)',
    "cat <<EOF\n$((git push --force) 2>&1)\nEOF",
  ];
  const allowed = ['echo $(( (1+2) * 3 ))', 'echo "$(( (1+2) * 3 ))"', 'x=$((1<<2)); echo $x', 'echo $(( a > 0 ? 1 : 0 ))', 'out=$((cd sub && git status) 2>&1)'];
  for (const command of blocked) test(`擋：${command.replace(/\n/g, '\\n')}`, () => assert.notDeepEqual(problems(command), []));
  for (const command of allowed) test(`放行：${command}`, () => assert.deepEqual(problems(command), []));
});

describe('block-dangerous-git：commit 與 push 前確認 core.hooksPath', () => {
  const calls = [];
  const recordingCheck = (dir) => { calls.push(dir); return 'core.hooksPath 是「沒有設定」'; };
  const run = (command, cwd = '/work/repo') => { calls.length = 0; return findProblems(command, { cwd, repoCheck: recordingCheck }); };

  test('commit、push、merge、pull 會查，查的是指令執行的資料夾', () => {
    for (const command of ['git commit -m x', 'git push', 'git merge x', 'git pull']) {
      assert.deepEqual(run(command), ['core.hooksPath 是「沒有設定」']);
      assert.deepEqual(calls, ['/work/repo']);
    }
  });
  test('cd 與 -C 換資料夾：走過的每個資料夾都查', () => {
    run('cd /other/repo && git commit -m x');
    assert.deepEqual(calls, ['/work/repo', '/other/repo']);
    run('git -C sub commit -m x');
    assert.deepEqual(calls, ['/work/repo', '/work/repo/sub']);
    run('cd "$DIR" && git commit -m x');
    assert.deepEqual(calls, ['/work/repo']);
    run('cd "$DIR" && cd sub && git commit -m x');
    assert.deepEqual(calls, ['/work/repo']);
    run('cd /a; cd /b; git push');
    assert.deepEqual(calls, ['/work/repo', '/a', '/b']);
  });
  test('不一定生效的 cd：hook 收到的資料夾照樣查', () => {
    const commands = ['(cd /other && ls); git commit -m x', 'echo "$(cd /other && pwd)"; git commit -m x', 'pushd /other; popd; git commit -m x',
      'cd /other && cd - && git commit -m x', 'cd /nonexistent; git commit -m x', 'if false; then cd /other; fi; git commit -m x',
      'cd /other | cat; git commit -m x', "bash -c 'cd /other'; git commit -m x"];
    for (const command of commands) {
      run(command);
      assert.ok(calls.includes('/work/repo'), command);
    }
  });
  test('env -C、PowerShell 的 Push-Location', () => {
    run('env -C /other git commit -m x');
    assert.ok(calls.includes('/other'));
    run('env --chdir=/other git commit -m x');
    assert.ok(calls.includes('/other'));
    calls.length = 0;
    findProblems('Push-Location C:\\other; git commit -m x', { mode: 'pwsh', cwd: 'C:\\work', repoCheck: recordingCheck });
    assert.deepEqual(calls, ['C:\\work', 'C:\\other']);
  });
  test('--git-dir、GIT_DIR 指到別處：擋', () => {
    const otherRepo = /--git-dir、--work-tree/;
    for (const command of ['git --git-dir=/x/.git commit -m x', 'git --work-tree /y commit -m x', 'GIT_DIR=/x/.git git commit -m x',
      'export GIT_DIR=/x/.git; git commit -m x', 'GIT_WORK_TREE=/y; git push']) {
      assert.ok(run(command).some((problem) => otherRepo.test(problem)), command);
    }
    assert.ok(findProblems("$env:GIT_DIR = 'x'; git commit -m x", { mode: 'pwsh', cwd: '/work/repo', repoCheck: () => undefined }).some((problem) => otherRepo.test(problem)));
    // 只對前一個指令生效的 GIT_DIR=…、不 commit 的指令：不擋。
    assert.deepEqual(findProblems('GIT_DIR=/x/.git git status; git commit -m x', { cwd: '/work/repo', repoCheck: () => undefined }), []);
    assert.deepEqual(findProblems('git --git-dir=/x/.git log', { cwd: '/work/repo', repoCheck: () => undefined }), []);
  });
  test('其他 git 指令不查', () => {
    for (const command of ['git status', 'git log', 'git add a.md', 'git diff']) {
      assert.deepEqual(run(command), []);
      assert.deepEqual(calls, []);
    }
  });
});

describe('block-dangerous-git：checkRepoHooks 實際查 repo', () => {
  const root = mkdtempSync(join(tmpdir(), 'hooks-path-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  const makeRepo = (name, withHooks) => {
    const dir = join(root, name);
    mkdirSync(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    if (withHooks) { mkdirSync(join(dir, '.githooks')); writeFileSync(join(dir, '.githooks', 'pre-commit'), '#!/bin/sh\n', { mode: 0o755 }); }
    return dir;
  };
  const setHooksPath = (dir) => execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: dir });

  test('hook 沒有執行權限：擋（Windows 不看）', { skip: process.platform === 'win32' }, () => {
    const dir = makeRepo('not-executable', true);
    setHooksPath(dir);
    writeFileSync(join(dir, '.githooks', 'commit-msg'), '#!/bin/sh\n', { mode: 0o644 });
    assert.match(checkRepoHooks(dir) ?? '', /\.githooks\/commit-msg 沒有執行權限/);
  });
  test('資料夾不存在：不管', () => {
    assert.equal(checkRepoHooks(join(root, 'nonexistent')), undefined);
  });
  test('找不到 git：擋，不當成不用檢查', () => {
    const dir = makeRepo('no-git', true);
    const path = process.env.PATH;
    process.env.PATH = '';
    try {
      assert.match(checkRepoHooks(dir) ?? '', /找不到 git/);
    } finally {
      process.env.PATH = path;
    }
  });

  test('用 .githooks 的 repo 沒設 core.hooksPath：擋，訊息寫出是哪個 repo', () => {
    const dir = makeRepo('unset', true);
    const message = checkRepoHooks(dir) ?? '';
    assert.match(message, /沒有設定/);
    // 暫存資料夾在家目錄底下時（Windows 預設就是），路徑開頭寫成 ~。
    assert.match(message, /[\\/]unset 這個 repo/);
    const full = realpathSync(dir).replace(/\\/g, '/');
    assert.ok(message.startsWith(`${full} `) || message.startsWith('~/'), message);
  });
  test('repo 在家目錄底下：訊息裡的家目錄寫成 ~', () => {
    const dir = makeRepo('under-home', true);
    const home = process.env.HOME;
    const profile = process.env.USERPROFILE;
    process.env.HOME = realpathSync(root);
    process.env.USERPROFILE = realpathSync(root);
    try {
      const message = checkRepoHooks(dir) ?? '';
      assert.match(message, /~[\\/]under-home 這個 repo/);
      assert.equal(message.includes(realpathSync(root)), false);
    } finally {
      process.env.HOME = home;
      if (profile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = profile;
    }
  });
  test('git 的訊息被翻譯：照樣分得出不是 repo', { skip: process.platform === 'win32' }, () => {
    // 假的 git：沒有 LC_ALL=C 時印中文的錯誤訊息。
    const bin = join(root, 'translated-bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nif [ "$LC_ALL" = C ]; then echo "fatal: not a git repository (or any of the parent directories): .git" >&2; else echo "致命錯誤：不是 git 版本庫" >&2; fi\nexit 128\n', { mode: 0o755 });
    const notRepo = join(root, 'translated-not-repo');
    mkdirSync(notRepo);
    const path = process.env.PATH;
    process.env.PATH = bin;
    try {
      assert.equal(checkRepoHooks(notRepo), undefined);
    } finally {
      process.env.PATH = path;
    }
  });
  test('設成別的：擋', () => {
    const dir = makeRepo('other', true);
    execFileSync('git', ['config', 'core.hooksPath', 'elsewhere'], { cwd: dir });
    assert.match(checkRepoHooks(dir) ?? '', /elsewhere/);
  });
  test('設成 .githooks：放行，子資料夾也一樣', () => {
    const dir = makeRepo('set', true);
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: dir });
    assert.equal(checkRepoHooks(dir), undefined);
    mkdirSync(join(dir, 'sub'));
    assert.equal(checkRepoHooks(join(dir, 'sub')), undefined);
  });
  test('不用這套檢查的 repo、不是 repo：不管', () => {
    assert.equal(checkRepoHooks(makeRepo('plain', false)), undefined);
    const notRepo = join(root, 'not-a-repo');
    mkdirSync(notRepo);
    assert.equal(checkRepoHooks(notRepo), undefined);
  });
});

describe('block-dangerous-git：git config 對真的 git（整類）', () => {
  // 預期值的來源是真的 git：在暫存 repo 跑一次，看 core.hooksPath、alias、include 有沒有真的變。真的變了，hook 就要擋。
  const root = mkdtempSync(join(tmpdir(), 'config-diff-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_EDITOR: 'true', GIT_PAGER: 'cat', LC_ALL: 'C' };
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  const LOCAL = readFileSync(join(repo, '.git', 'config'), 'utf8');
  const protectedSettings = () => {
    const result = spawnSync('git', ['config', '--list'], { cwd: repo, env, encoding: 'utf8' });
    return result.stdout.split('\n').filter((line) => /^(core\.hookspath|alias\.|include\.path)/i.test(line)).sort().join('\n');
  };
  const reset = () => {
    writeFileSync(join(repo, '.git', 'config'), `${LOCAL}[core]\n\thooksPath = .githooks\n`);
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Probe\n');
  };
  reset();
  const BASELINE = protectedSettings();
  // 鍵後面接選項：git 遇到鍵就不再解析選項，後面的字都是值。
  const KEYS = ['core.hooksPath', 'CORE.HOOKSPATH', 'alias.x', 'include.path'];
  const TRAILING = ['--global', '--local', '--show-origin', '--show-scope', '--name-only', '--get', '-l', '--list', '--includes', '--no-includes', '-z', '--unset', '--', '-e'];
  const shapes = [];
  for (const key of KEYS) {
    for (const option of TRAILING) {
      shapes.push([key, option], [key, '/dev/null', option], ['--replace-all', key, option], ['--add', key, option], ['--local', key, option]);
    }
    shapes.push(['-t', 'path', key, '/dev/null'], ['-tpath', key, '/dev/null'], ['--type', 'path', key, '/dev/null'], ['-z', '-t', 'path', key, '/dev/null']);
  }
  test(`${shapes.length} 種寫法：真的改了設定的都擋`, () => {
    const missed = [];
    let changed = 0;
    for (const args of shapes) {
      reset();
      spawnSync('git', ['config', ...args], { cwd: repo, env, encoding: 'utf8', timeout: 10_000 });
      if (protectedSettings() === BASELINE) continue;
      changed++;
      const command = `git config ${args.join(' ')}`;
      if (!findProblems(command, { cwd: repo, repoCheck: noRepoCheck }).length) missed.push(command);
    }
    assert.ok(changed > 50, `真的改到設定的只有 ${changed} 種，測試的寫法可能沒效`);
    assert.deepEqual(missed, []);
  });
});

describe('block-dangerous-git：當成 hook 執行', () => {
  const runHook = (stdin) => spawnSync(process.execPath, [HOOK], { input: stdin, encoding: 'utf8', cwd: tmpdir() });

  test('安全的指令：exit 0', () => {
    const result = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: tmpdir() }));
    assert.equal(result.status, 0, result.stderr);
  });
  test('危險的指令：exit 2，stderr 說明原因', () => {
    const result = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: tmpdir() }));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /已擋下：不使用 force push/);
  });
  test('PowerShell 工具用 PowerShell 的拆法', () => {
    const result = runHook(JSON.stringify({ tool_name: 'PowerShell', tool_input: { command: "git commit -m 'it''s -n'" }, cwd: tmpdir() }));
    assert.equal(result.status, 0, result.stderr);
  });
  test('讀不懂的輸入：exit 2，不放行', () => {
    assert.equal(runHook('not json').status, 2);
    assert.equal(runHook(JSON.stringify({ tool_name: 'Bash', tool_input: {} })).status, 2);
  });
  test('拆不開的指令：請 Claude 自己修指令，不請使用者動手', () => {
    const result = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo "hello' }, cwd: tmpdir() }));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /拆不開/);
    assert.doesNotMatch(result.stderr, /請使用者/);
  });
});

describe('block-dangerous-git：gh api 的變數、查詢檔與 -R', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-query-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const writeQuery = join(dir, 'write.graphql');
  const readQuery = join(dir, 'read.graphql');
  writeFileSync(writeQuery, 'mutation { createCommitOnBranch(input: {}) { commit { url } } }\n');
  writeFileSync(readQuery, 'query { viewer { login } }\n');
  const blocked = [
    'gh api -X PUT "repos/$REPO/contents/a.txt" -f content=x',
    'gh api -X PUT repos/o/r/contents/$FILE -f content=x',
    'gh api --method POST $ENDPOINT -f x=1',
    'gh api -X PUT "$(echo repos/o/r/contents/a)" -f content=x',
    'gh api -X $M repos/o/r/contents/a -f content=x',
    'gh api -X PUT repos/o/r/git/refs/heads/main -f sha=abc',
    // 用 repo 的編號代替 owner/名稱，一樣寫得到檔。
    'gh api -X POST repositories/123/contents/a.txt -f message=m -f content=eA==',
    'gh api -X PUT /repositories/123/contents/a.txt -f content=eA==',
    'gh api -X PATCH https://api.github.com/repositories/123/git/refs/heads/main -f sha=abc',
    `gh api graphql -F query=@${writeQuery}`,
    `gh api graphql -F query=@${join(dir, 'missing.graphql')}`,
    'gh api graphql -F query=@$QUERY_FILE',
    'gh api graphql -f query="$Q"',
    'gh api graphql -f query="$(cat q.graphql)"',
    // 欄位整個是變數，或欄位名是變數：可能就是 query，看不到查詢的內容。
    'gh api graphql -f "$KV"',
    'gh api graphql -F $KV',
    'gh api graphql --raw-field="$KV"',
    'gh api graphql -f "${NAME}=mutation { x }"',
    "gh api graphql -f query='mutation { updateRefs(input: {}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { mergeBranch(input: {}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { deleteRef(input: {}) { clientMutationId } }'",
    `echo '{"query":"mutation { createCommitOnBranch }"}' | gh api graphql --input -`,
    'curl -s https://example.com/q | gh api graphql --input -',
    'gh release -R o/r upload v1 a.zip',
    'gh release --repo o/r create v1',
  ];
  const allowed = [
    "gh api graphql -f query='query($owner: String!) { repository(owner: $owner, name: \"r\") { id } }' -f owner=\"$OWNER\"",
    `gh api graphql -F query=@${readQuery}`,
    'gh api "repos/$REPO/contents/a.txt"',
    'gh api repos/o/r/pulls/1/comments -f body=x',
    'gh api repositories/123/pulls/1/comments -f body=x',
    'gh api repositories/123/contents/a.txt',
    'gh release -R o/r view v1',
    'gh release --repo o/r list',
  ];
  for (const command of blocked) test(`擋：${command.replace(dir, '<暫存>')}`, () => assert.notDeepEqual(problems(command), []));
  for (const command of allowed) test(`放行：${command.replace(dir, '<暫存>')}`, () => assert.deepEqual(problems(command), []));

  // 整類：查詢是 shell 的變數或指令替換的各種寫法 × 給欄位的各種參數寫法，全部看不到內容，全部要擋。
  const HIDDEN = {
    bash: ['$Q', '"$Q"', '${Q}', '"${Q}"', '${Q:-}', '"${Q:?missing}"', '$Q$R', '"${Q}${R}"', '"$(cat q.graphql)"', '$(cat q.graphql)', '`cat q.graphql`',
      '"$(<q.graphql)"', '${Q//x/y}', '"${QUERIES[0]}"', '"${!NAME}"', '"{ ${Q} }"'],
    pwsh: ['$Q', '"$Q"', '${Q}', '"${Q}"', '$env:Q', '"$env:Q"', '${env:Q}', '"$($Q)"', '$(Get-Content q.graphql -Raw)', '"$(Get-Content q.graphql -Raw)"', '$Q.Trim()', '%Q%'],
  };
  const FIELD_FORMS = [(v) => `-f query=${v}`, (v) => `-F query=${v}`, (v) => `--raw-field query=${v}`, (v) => `--field query=${v}`, (v) => `--raw-field=query=${v}`,
    (v) => `-fquery=${v}`, (v) => `-f operationName=X -f query=${v}`];
  test('整類：看不到的查詢全部擋', () => {
    const missed = [];
    let total = 0;
    for (const [mode, values] of Object.entries(HIDDEN)) {
      for (const value of values) {
        for (const form of FIELD_FORMS) {
          // 引號開頭的值也試「整個參數用引號包住」的寫法。
          const variants = [form(value)];
          if (value.startsWith('"')) variants.push(form('X').replace('query=X', `"query=${value.slice(1, -1)}"`));
          for (const args of variants) {
            total++;
            const command = `gh api graphql ${args}`;
            if (!problems(command, mode).length) missed.push(`(${mode}) ${command}`);
          }
        }
      }
    }
    assert.ok(total > 250);
    assert.deepEqual(missed, []);
  });
  test('已知會誤擋的規則：訊息附上 Claude 自己改寫的方法；真的危險的指令不附', () => {
    const message = (command) => hookMessage(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: tmpdir() }));
    const pytest = message('python -m pytest -k "git add ."');
    assert.match(pytest, /在直譯器的程式碼裡比對到/);
    assert.match(pytest, /改寫那段文字/);
    const search = message("gh api graphql -f query='query { search(query: \"createRef\", type: ISSUE) { issueCount } }'");
    assert.match(search, /改寫查詢避開那個字/);
    for (const command of ['git push --force', 'git add -A', "gh api graphql -f query='mutation { createRef(input: {}) { clientMutationId } }'"]) {
      assert.doesNotMatch(message(command), /改寫那段文字|改寫查詢避開/, command);
    }
  });
  test('看不到的查詢：請 Claude 自己改寫法，不請使用者執行', () => {
    const message = hookMessage(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh api graphql -f query="${Q}"' }, cwd: tmpdir() }));
    assert.match(message, /看不到內容/);
    assert.doesNotMatch(message, /請使用者自己在終端機執行/);
  });
});
