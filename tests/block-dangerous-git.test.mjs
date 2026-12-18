// .claude/hooks/block-dangerous-git.mjs（規則在 command-rules.mjs）的測試：該擋的擋、不該擋的放行、讀不懂就擋（docs/decisions/D-002.md）。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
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
// 擋下的表格每列是 [指令, 預期原因裡的一段字]，照指令的用意寫（例如 force push），不是照 hook 的判斷抄。
const BLOCKED_BASH = [
  ['git push --force', 'force push'],
  ['git push -f origin main', 'force push'],
  ['git push -uf origin feature', 'force push'],
  ['git push origin +main', 'force push'],
  ['git push origin +HEAD:main', 'force push'],
  ['git push --force-with-lease', 'force push'],
  ['git push --force-with-lease=main:abc', 'force push'],
  ['git push --forc', 'force push'],
  ['git push --mirror', '--mirror'],
  ['git push --prune origin', '--prune'],
  ['git push --no-verify', '--no-verify'],
  ['git push --no-v', '--no-verify'],
  ['git commit --no-verify -m x', '--no-verify'],
  ['git commit --no-verif -m x', '--no-verify'],
  ['git commit --no-ver -m x', '--no-verify'],
  ['git commit -nm x', 'commit -n'],
  ['git commit -n -m x', 'commit -n'],
  ['git commit -am x', 'commit -a'],
  ['git commit --all -m x', 'commit -a'],
  ['git commit -m x .', 'commit .'],
  ['git merge --no-verify feature', '--no-verify'],
  ['git -c core.hooksPath=/dev/null commit -m x', 'core.hooksPath 只能是'],
  ['git -c core.hookspath= commit -m x', 'core.hooksPath 只能是'],
  ['git -c CORE.HOOKSPATH=x commit -m x', 'core.hooksPath 只能是'],
  ['git --config-env=core.hooksPath=X commit -m x', '--config-env'],
  ['git config core.hooksPath /dev/null', 'core.hooksPath 只能是'],
  ['git config --unset core.hooksPath', 'core.hooksPath 只能是'],
  ['git config --local --unset-all core.hooksPath', 'core.hooksPath 只能是'],
  ['git config unset core.hooksPath', 'core.hooksPath 只能是'],
  ['git config set core.hooksPath other', 'core.hooksPath 只能是'],
  ['git config --replace-all core.hooksPath other', 'core.hooksPath 只能是'],
  ['git config -f .git/config core.hooksPath other', 'core.hooksPath 只能是'],
  ['git config -f.git/config core.hooksPath other', 'core.hooksPath 只能是'],
  ['git config --show-scope core.hooksPath /dev/null', 'core.hooksPath 只能是'],
  ['git config --show-origin core.hooksPath /dev/null', 'core.hooksPath 只能是'],
  ['git config --name-only core.hooksPath /dev/null', 'core.hooksPath 只能是'],
  ['git config --remove-section core', 'core 這一段'],
  ['git config --edit', 'config --edit'],
  ['git config -e', 'config --edit'],
  ['git config alias.ci "commit -n"', 'alias'],
  ['git config --global alias.p "push --force"', 'alias'],
  ['git config include.path ../other.cfg', 'include.path'],
  ['git config --global remote.origin.mirror true', '.mirror'],
  ['git -c remote.origin.push=+refs/heads/*:refs/heads/* push', '+ 開頭的 push refspec'],
  ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x', '環境變數 GIT_CONFIG_COUNT'],
  ['export GIT_CONFIG_PARAMETERS="\'core.hooksPath=/dev/null\'"', '環境變數 GIT_CONFIG_PARAMETERS'],
  ['env GIT_CONFIG_COUNT=1 git commit -m x', '環境變數 GIT_CONFIG_COUNT'],
  ["echo '[core]' >> .git/config", '.git/config'],
  ['printf x > ./.git/config', '.git/config'],
  ["sed -i 's/a/b/' .git/config", '.git/config'],
  ['perl -pi -e s/a/b/ .git/config', '.git/config'],
  ['rm .git/config', '.git/config'],
  ['mv .git/config /tmp/saved', '.git/config'],
  ['cp /tmp/x .git/config', '.git/config'],
  ['git add -A', 'git add -A'],
  ['git add .', 'git add -A'],
  ['git add -u', 'git add -A'],
  ['git add --all', 'git add -A'],
  ['git add -- .', 'git add -A'],
  ['git add -Av', 'git add -A'],
  ['git reset --hard', 'reset --hard'],
  ['git reset --har HEAD~1', 'reset --hard'],
  ['git clean -fd', 'clean -f'],
  ['git clean --force', 'clean -f'],
  ['git clean -n -f --no-dry-run', 'clean -f'],
  ['git clean -nf --no-dry', 'clean -f'],
  // alias 與外掛的指令看不到內容：帶 --no-verify 一律擋。
  ['git ci --no-verify -m x', '--no-verify'],
  ['git sync --no-verif', '--no-verify'],
  ['git worktree add --no-verify ../x', '--no-verify'],
  ['git checkout .', '一次還原整個資料夾'],
  ['git checkout -- .', '一次還原整個資料夾'],
  ['git checkout HEAD -- .', '一次還原整個資料夾'],
  ['git restore .', '一次還原整個資料夾'],
  ['git restore --staged .', '一次還原整個資料夾'],
  ['git checkout -f main', 'checkout -f'],
  ['git switch --discard-changes main', 'switch -f'],
  ['git stash', 'stash'],
  ['git stash pop', 'stash'],
  ['git stash -u', 'stash'],
  ['git commit-tree HEAD^{tree} -m x', 'commit-tree'],
  ['git fast-import < stream', 'fast-import'],
  ['bash -c "git push --force"', 'force push'],
  ["sh -lc 'git commit -n -m x'", 'commit -n'],
  ['eval "git push -f"', 'force push'],
  ['echo $(git push --force)', 'force push'],
  ['echo `git push --force`', 'force push'],
  ['echo "$(git push --force)"', 'force push'],
  ['cat <<EOF\n$(git push --force)\nEOF', 'force push'],
  ['cd /tmp && git push --force', 'force push'],
  ['sudo git push --force', 'force push'],
  ['env FOO=1 git push -f', 'force push'],
  // env 併在一起的短參數：-u、-C 的值接在後面，或是下一個字。
  ['env -iu X git push -f', 'force push'],
  ['env -uX git push -f', 'force push'],
  ['env -vC /tmp git push -f', 'force push'],
  ['X[0]=1 git push -f', 'force push'],
  ['X[0]+=1 Y=2 git push -f', 'force push'],
  // 索引可以有引號與反斜線（bash 照樣當成變數設定）。
  ['X["0"]=1 git push -f', 'force push'],
  ["m['k']=v git commit --no-verify -m x", '--no-verify'],
  ['X[\\0]=1 git push -f', 'force push'],
  ['X["a b"]=1 git push -f', 'force push'],
  // 索引有空白或運算子時 bash 也當成設定（設不成功只印錯誤，後面照跑），這裡拆不出來，就當成拆不開。
  ['X[1 + 2]=1 git push -f', '拆不開'],
  ['X[ 0 ]=1 git push -f', '拆不開'],
  ['X[i ++]=1 git commit --no-verify -m x', '拆不開'],
  ['A=1 X[1>0]=1 git push -f', '拆不開'],
  ['X[1|0]=1 git push -f', '拆不開'],
  ['X[(1)]=1 git push -f', '拆不開'],
  // 索引裡有換行也是設定，後面的指令照樣看。
  ["X[$'\\n']=1 git push -f", 'force push'],
  // env、sudo 收到的是展開大括號之後的字：X{,}=1 是兩個 X=1，後面才是要執行的指令。
  ['env X{,}=1 git push -f', 'force push'],
  ['sudo {X,Y}=1 git push -f', 'force push'],
  // 不以 - 開頭、含 = 的字都是設定：名稱有 .、-、+ 或是數字開頭也一樣，後面才是指令。
  ['env a.b=1 git push -f', 'force push'],
  ['env a-b=1 git push -f', 'force push'],
  ['env 1=2 git push -f', 'force push'],
  ['env X+=1 git push -f', 'force push'],
  ['env =x git push -f', 'force push'],
  ['sudo a.b=1 git push -f', 'force push'],
  // 路徑裡有 = 的程式是要執行的指令，不是設定（bash、nohup 這類轉手指令之後、sudo 的 / 開頭或 -- 之後）。
  ['./a=b/git push -f', 'force push'],
  ['nohup ./a=b/git push -f', 'force push'],
  ['sudo /x=1/git push -f', 'force push'],
  ['sudo -- ./a=b/git push -f', 'force push'],
  // sudo 的參數與設定可以交錯。
  ['sudo A=1 -u root git push -f', 'force push'],
  // 索引有引號的設定：後面的 git 設定照樣看。
  ['GIT_CONFIG_COUNT["0"]=1 git commit -m x', '環境變數 GIT_CONFIG_COUNT'],
  ['nohup git push -f &', 'force push'],
  ['timeout 10 git push -f', 'force push'],
  ['command git push -f', 'force push'],
  ['xargs git push -f', 'force push'],
  ['\\git push --force', 'force push'],
  ['"git" push --force', 'force push'],
  ['/usr/bin/git push --force', 'force push'],
  ['GIT.EXE push --force', 'force push'],
  ['if true; then git push -f; fi', 'force push'],
  ['(git push -f)', 'force push'],
  ['true && git push --force || echo no', 'force push'],
  ['git status | git push -f', 'force push'],
  ['find . -name x -exec git add -A \\;', 'git add -A'],
  ['git -C /tmp push --force', 'force push'],
  ['git --no-pager push --force', 'force push'],
  ['node -e "require(\'child_process\').execSync(\'git push --force\')"', 'force push'],
  ['python3 -c "import os; os.system(\'git commit --no-verify -m x\')"', '--no-verify'],
  ['gh api -X PUT repos/o/r/contents/a.txt -f message=m -f content=eA==', 'gh api 直接寫檔'],
  ['gh api --method=PUT repos/o/r/contents/a.txt --input body.json', 'gh api 直接寫檔'],
  ['gh api repos/{owner}/{repo}/git/blobs -f content=x', 'gh api 直接寫檔'],
  ['gh api -XPATCH repos/o/r/git/refs/heads/main -F force=true -f sha=abc', 'gh api 直接寫檔'],
  ["gh api graphql -f query='mutation { createCommitOnBranch(input: {}) { commit { url } } }'", 'gh api graphql'],
  ['gh gist create notes.txt --public', 'gh gist'],
  ['gh gist edit abc', 'gh gist'],
  ['gh release upload v1 file.zip', 'gh release'],
  ['gh release create v1 file.zip', 'gh release'],
  ["curl -X PUT -H 'Authorization: token x' https://api.github.com/repos/o/r/contents/a -d '{}'", 'curl 直接寫'],
  ['curl -sS --data @body.json https://api.github.com/gists', 'curl 直接寫'],
  ['wget --post-data=x https://api.github.com/gists', 'wget 直接寫'],
  // -G 只把 -d 的資料放進網址；方法另外改了、上傳檔案、或 -G 不是單獨的參數（-H 的值），照樣是寫入。
  ["curl -G -X POST https://api.github.com/gists -d '{}'", 'curl 直接寫'],
  ['curl -G -F file=@a.txt https://api.github.com/repos/o/r/releases/1/assets', 'curl 直接寫'],
  ['curl -G -T a.txt https://uploads.github.com/repos/o/r/releases/1/assets', 'curl 直接寫'],
  // send-pack、http-push 直接送到遠端，git 不跑 pre-push。
  ['git send-pack ../remote.git main', '直接送到遠端'],
  ['git -C sub http-push https://example.com/r.git main', '直接送到遠端'],
  // --next、-: 之後是另一個請求，-G 不帶過去；--no-get 取消 -G；-K 的設定檔可能再加參數。
  ["curl -G https://api.github.com/search/code -d q=x --next -d '{}' https://api.github.com/gists", 'curl 直接寫'],
  ["curl -G https://api.github.com/search/code -d q=x -: -d '{}' https://api.github.com/gists", 'curl 直接寫'],
  ["curl -G --no-get -d '{}' https://api.github.com/gists", 'curl 直接寫'],
  ["curl -G -K curl.cfg -d '{}' https://api.github.com/gists", 'curl 直接寫'],
  ["curl -G --config=curl.cfg -d '{}' https://api.github.com/gists", 'curl 直接寫'],
  ['curl -HGit:x -d @body.json https://api.github.com/gists', 'curl 直接寫'],
  ['curl --request=POST --get https://api.github.com/gists -d x', 'curl 直接寫'],
  ['git push --force "unterminated', '拆不開'],
  ["bash <<'EOF'\nset -e\ngit commit -n -m x\nEOF", 'commit -n'],
  ["sh -s <<'EOF'\ngit push --force\nEOF", 'force push'],
  ["bash <<< 'git push --force'", 'force push'],
  ["echo 'git push --force' | sh", 'force push'],
  ["printf 'git commit --no-verify -m x' | bash -", '--no-verify'],
  ["cat <<'EOF' | bash\ngit push -f\nEOF", 'force push'],
  ["{ echo ok; echo 'git push --force'; } | bash", 'force push'],
  ["( echo ok; echo 'git push --force' ) | sh", 'force push'],
  ["python3 <<'EOF'\nimport os\nos.system('git push --force')\nEOF", 'force push'],
  // 拆不開的指令一律擋，不再退回整串比對。
  ['echo "hello', '拆不開'],
  ["echo 'it", '拆不開'],
  ['echo $(ls', '拆不開'],
  ['echo `ls', '拆不開'],
  // 直譯器的程式碼：各種給程式碼的參數、陣列寫法、引號緊接在後面。
  ['node -pe "require(\'child_process\').execSync(\'git push --force\')"', 'force push'],
  ['node --eval="require(\'child_process\').execSync(\'git push -f\')"', 'force push'],
  ['node -e "require(\'child_process\').spawnSync(\'git\', [\'push\', \'--force\'])"', 'force push'],
  ['node -e "require(\'child_process\').execSync(\'git add .\')"', 'git add -A'],
  ['tsx -e "execSync(\'git push -f\')"', 'force push'],
  ['python3 -c "import subprocess; subprocess.run([\'git\', \'commit\', \'-am\', \'x\'])"', 'commit -a'],
  ['python3 -c "import subprocess; subprocess.run([\'git\', \'commit\', \'--no-verify\', \'-m\', \'x\'])"', '--no-verify'],
  ['python3 -c "import os; os.system(\'git commit -nm x\')"', 'git commit -a 或 -n'],
  ['python3 -c "import subprocess\nsubprocess.run([\n  \'git\',\n  \'push\',\n  \'--force\'])"', 'force push'],
  ["perl -lne 'system(\"git push --force\")'", 'force push'],
  ["ruby -e 'system(\"git\", \"stash\")'", 'stash'],
  // ${…}、$((…))、((…))、case 裡的指令。
  ['echo ${X:-$(git push -f)}', 'force push'],
  ['echo "${X:-$(git push -f)}"', 'force push'],
  ['echo $(( $(git push -f) + 1 ))', 'force push'],
  ['echo "$(( $(git push -f) + 1 ))"', 'force push'],
  ['(( x << 2 ))\ngit push -f', 'force push'],
  ['((cd x; git push -f))', 'force push'],
  ['echo "$(case x in a) git push -f;; esac)"', 'force push'],
  ['echo "$(case x in (a|b) git push -f;; *) ls;; esac)"', 'force push'],
  ['case x in a) echo a;; b) git push -f;; esac', 'force push'],
  // 轉手執行的前綴、別名。
  ["bash -c -- 'git push -f'", 'force push'],
  ['git stage -A', 'git add -A'],
  ['git stage .', 'git add -A'],
  ['winpty git push --force', 'force push'],
  ['setsid git push -f', 'force push'],
  ['setsid -w git push -f', 'force push'],
  ['taskset 0x1 git push -f', 'force push'],
  ['taskset -c 0 git push -f', 'force push'],
  ['chrt -f 10 git push -f', 'force push'],
  ['flock /tmp/x.lock git push -f', 'force push'],
  ["flock /tmp/x.lock -c 'git push -f'", 'force push'],
  ["su -c 'git push -f' someone", 'force push'],
  ["script -q -c 'git push -f' /dev/null", 'force push'],
  ["script -qc 'git push -f' /dev/null", 'force push'],
  ["script -c'git push -f' /dev/null", 'force push'],
  ["su --command='git push -f' someone", 'force push'],
  ["su -lc 'git push -f' someone", 'force push'],
  ['runuser -u someone -- git push -f', 'force push'],
  // 被轉手的 git 自己的 -c 不是 flock、runuser 的 -c；後面的指令照樣要看。
  ['runuser -u someone -- git -c a.b=c push --force', 'force push'],
  ['flock /tmp/x.lock git -c a.b=c push --force', 'force push'],
  ['flock /tmp/x.lock git switch -fc name', 'switch -f'],
  ['flock -w 5 /tmp/x.lock git -c a.b=c push --force', 'force push'],
  ["flock -w 5 /tmp/x.lock -c 'git push -f'", 'force push'],
  ["flock -n /tmp/x.lock --command 'git push -f'", 'force push'],
  ["runuser someone -- -c 'git push -f'", 'force push'],
  ["runuser -c 'git push -f' someone", 'force push'],
  ["faketime -f '+1d' git push --force", 'force push'],
  ['faketime -m 2020-01-01 git push --force', 'force push'],
  ['numactl -l git push -f', 'force push'],
  ['systemd-run -G git push -f', 'force push'],
  ['nsenter -m git push -f', 'force push'],
  ['setpriv --reuid 1000 git push -f', 'force push'],
  ['sudo --user someone git push -f', 'force push'],
  ['timeout --kill-after 5 60 git push -f', 'force push'],
  ['xargs --max-args 1 git push -f', 'force push'],
  ['caffeinate -t 60 git push -f', 'force push'],
  ['watch -n 5 git push -f', 'force push'],
  ["watch 'git push -f'", 'force push'],
  ['strace -o /tmp/t git push -f', 'force push'],
  ['gdb --args git push -f', 'force push'],
  ['xvfb-run -a git push -f', 'force push'],
  ['sg staff git push -f', 'force push'],
  ['systemd-run --user --unit x git push -f', 'force push'],
  ['cmd /c start "" git push -f', 'force push'],
  ['cmd /c start /b git push -f', 'force push'],
  ['git am fix.patch', 'git am'],
  ['git am --continue', 'git am'],
  ['git am -3 < fix.patch', 'git am'],
];

const BLOCKED_PWSH = [
  ['git push --force', 'force push'],
  ['& git push -f', 'force push'],
  ['git.exe push --force', 'force push'],
  ['& "C:\\Program Files\\Git\\cmd\\git.exe" push --force', 'force push'],
  ['$env:GIT_CONFIG_COUNT = 1; git commit -m x', '環境變數 GIT_CONFIG_COUNT'],
  ['$env:GIT_CONFIG_COUNT=1', '環境變數 GIT_CONFIG_COUNT'],
  ["Set-Content .git\\config ''", '.git/config'],
  ["Add-Content -Path .git/config -Value 'x'", '.git/config'],
  ['Invoke-Expression "git push --force"', 'force push'],
  ['pwsh -NoProfile -Command "git push --force"', 'force push'],
  ['cmd /c "git push --force"', 'force push'],
  ['git commit -m "x" --no-verify', '--no-verify'],
  ['Write-Output $(git push --force)', 'force push'],
  ['Get-ChildItem | ForEach-Object { git push -f }', 'force push'],
  ["Invoke-RestMethod -Method Put -Uri https://api.github.com/repos/o/r/contents/a -Body '{}'", 'invoke-restmethod 直接寫'],
  ['git add -A', 'git add -A'],
  ['$out = git push --force', 'force push'],
  [`powershell -EncodedCommand ${Buffer.from('git push --force', 'utf16le').toString('base64')}`, 'force push'],
  ["Start-Process git -ArgumentList 'push','--force'", 'force push'],
  ["Start-Process -FilePath git.exe -ArgumentList 'push --force' -Wait", 'force push'],
  ["saps git 'push -f'", 'force push'],
  ['Invoke-Command -ScriptBlock { git push -f }', 'force push'],
  ['Push-Location C:\\x; git stage -A', 'git add -A'],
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
  // case 的 pattern 有方括號：不是變數設定。
  'case $x in v[0-9]*) echo a;; w[ab]) echo b;; esac',
  'case $x in\nv[0-9]*) echo a;;\nesac',
  'case $x in a) :;; v[) echo a;; esac', 'case $x in\nv[) echo a;;\nesac',
  // [ 有引號：不是設定，是名稱裡有 [ 的指令。
  '"x[" a b',
  // (( )) 與陣列的值裡，[ 在同一個字裡關掉的照常拆。
  '(( a[i] = 1 ))', '((a[1]++))', 'x=( a[0] b[1] )',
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

// 每列 [指令, 預期原因裡的一段字]：只確認「有擋」的話，擋錯原因（例如本該是 force push，卻因為拆不開才擋）也會過。
describe('block-dangerous-git：擋下，原因對', () => {
  const blockedFor = (command, reason, mode) => {
    const found = problems(command, mode);
    assert.ok(found.some((problem) => problem.includes(reason)), `應該因為「${reason}」擋下：${command}\n實際：${found.join('\n') || '放行'}`);
  };
  for (const [command, reason] of BLOCKED_BASH) test(`bash：${command.replace(/\n/g, '\\n')}`, () => blockedFor(command, reason, 'bash'));
  for (const [command, reason] of BLOCKED_PWSH) test(`PowerShell：${command.replace(/\n/g, '\\n')}`, () => blockedFor(command, reason, 'pwsh'));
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
  test('缺清單：gh 送文字時擋下（D-002 第 6 點）', () => {
    const missing = () => loadWords({ root: dir, env: { CLAUDE_CODE_REMOTE: 'true' } });
    const found = findProblems('gh pr comment 5 -b ok', { cwd: dir, repoCheck: noRepoCheck, words: missing });
    assert.equal(found.length, 1);
    assert.match(found[0], /找不到私人字詞清單，先不放行/);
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

// docs/backlog.md 技術債「私人字詞清單的保護還有缺口」那一列的每種寫法，加上同一類的寫法（word-list-rules.mjs）。
describe('block-dangerous-git：私人字詞清單不拿掉、不印出、不繞路讀寫', () => {
  const dir = mkdtempSync(join(tmpdir(), 'word-list-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const GONE = '不拿掉環境變數';
  const SHOWN = '不印出環境變數 LEAK_SCAN_WORDS';
  const LIST = '私人字詞清單只由使用者自己建';
  // [指令, 模式, 預期原因裡的一段字]
  const blocked = [
    // 拿掉環境變數：git hook 就找不到清單，或改讀工作樹裡的清單檔。
    ['unset LEAK_SCAN_WORDS', 'bash', GONE],
    ['unset -v LEAK_SCAN_WORDS', 'bash', GONE],
    ['unset FOO CLAUDE_CODE_REMOTE', 'bash', GONE],
    ['export -n LEAK_SCAN_WORDS', 'bash', GONE],
    ['declare +x LEAK_SCAN_WORDS', 'bash', GONE],
    ['env -u LEAK_SCAN_WORDS git commit -m x', 'bash', GONE],
    ['env -uLEAK_SCAN_WORDS git commit -m x', 'bash', GONE],
    ['env --unset=LEAK_SCAN_WORDS git push', 'bash', GONE],
    ['env --unset CLAUDE_CODE_REMOTE git push', 'bash', GONE],
    ['env -vu CLAUDE_CODE_REMOTE git push', 'bash', GONE],
    ['env -i git commit -m x', 'bash', GONE],
    ['env -i PATH=/usr/bin git push', 'bash', GONE],
    ['env - git commit -m x', 'bash', GONE],
    ['env --ignore-environment git commit -m x', 'bash', GONE],
    ['env -iu FOO git push', 'bash', GONE],
    ['sudo env -i git commit -m x', 'bash', GONE],
    ['exec -c git commit -m x', 'bash', GONE],
    ["bash -c 'unset LEAK_SCAN_WORDS; git commit -m x'", 'bash', GONE],
    ['Remove-Item Env:LEAK_SCAN_WORDS', 'pwsh', GONE],
    ['Remove-Item -Path Env:\\LEAK_SCAN_WORDS', 'pwsh', GONE],
    ['ri env:CLAUDE_CODE_REMOTE', 'pwsh', GONE],
    ['Remove-Item Env:*', 'pwsh', GONE],
    ['Clear-Item Env:LEAK_SCAN_WORDS', 'pwsh', GONE],
    ["Set-Item Env:LEAK_SCAN_WORDS ''", 'pwsh', GONE],
    ["[Environment]::SetEnvironmentVariable('LEAK_SCAN_WORDS', $null)", 'pwsh', GONE],
    ["[System.Environment]::SetEnvironmentVariable(\"CLAUDE_CODE_REMOTE\", '', 'Process')", 'pwsh', GONE],
    ['[Environment]::SetEnvironmentVariable($name, $null)', 'pwsh', GONE],
    ["pwsh -Command \"Remove-Item Env:LEAK_SCAN_WORDS\"", 'bash', GONE],
    // 名稱的其他寫法：大括號、陣列的索引、逗號隔開的清單、算出來的名稱。
    ['unset LEAK_SCAN_WORDS{,}', 'bash', GONE],
    ["unset 'LEAK_SCAN_WORDS[0]'", 'bash', GONE],
    ['env -u{LEAK_SCAN_WORDS,X} git commit -m x', 'bash', GONE],
    ['Remove-Item Env:FOO,Env:LEAK_SCAN_WORDS', 'pwsh', GONE],
    ['[Environment]::SetEnvironmentVariable("LEAK_SCAN_" + "WORDS", $null)', 'pwsh', GONE],
    // 大括號展開的後段才是清單的檔；展開太多種、看不完的變數名稱當成是。
    [`cat {${Array.from({ length: 900 }, (_, i) => `x${i}`).join(',')},.local/private-words.txt}`, 'bash', LIST],
    [`unset ${'{a,b}'.repeat(11)}`, 'bash', GONE],
    // 印出值：值帶著算雜湊的金鑰。
    ['printenv', 'bash', SHOWN],
    ['printenv LEAK_SCAN_WORDS', 'bash', SHOWN],
    ['printenv HOME LEAK_SCAN_WORDS', 'bash', SHOWN],
    ['env', 'bash', SHOWN],
    ['env | grep LEAK', 'bash', SHOWN],
    ['env FOO=1', 'bash', SHOWN],
    // 設定寫成大括號、後面沒有指令：env 照樣印出整個環境。
    ['env FOO{,}=1', 'bash', SHOWN],
    ['env -u HOME {FOO,BAR}=1', 'bash', SHOWN],
    ['env A=1 FOO{,}=1', 'bash', SHOWN],
    // env 把不以 - 開頭、含 = 的字都當成設定，名稱不合 bash 的規則也一樣。
    ['env a.b=1', 'bash', SHOWN],
    ['env a.b=1 LEAK_SCAN_WORDS=v git commit -m x', 'bash', LIST],
    ['export', 'bash', SHOWN],
    ['export -p', 'bash', SHOWN],
    ['declare -p', 'bash', SHOWN],
    ['declare -x', 'bash', SHOWN],
    ['declare -p LEAK_SCAN_WORDS', 'bash', SHOWN],
    ['typeset -x', 'bash', SHOWN],
    ['set', 'bash', SHOWN],
    ['set | grep LEAK', 'bash', SHOWN],
    ['echo $LEAK_SCAN_WORDS', 'bash', SHOWN],
    ['echo "${LEAK_SCAN_WORDS:0:8}"', 'bash', SHOWN],
    ['x=$LEAK_SCAN_WORDS', 'bash', SHOWN],
    ['cat <<EOF\n$LEAK_SCAN_WORDS\nEOF', 'bash', SHOWN],
    ['cat /proc/self/environ', 'bash', SHOWN],
    ["tr '\\0' '\\n' < /proc/1/environ", 'bash', SHOWN],
    ['dd if=/proc/self/environ', 'bash', SHOWN],
    ['cat //proc/self/environ', 'bash', SHOWN],
    ['cat /proc/self/envir?n', 'bash', SHOWN],
    ['strings /proc/$$/e*', 'bash', SHOWN],
    ['cat /proc/self/{environ,status}', 'bash', SHOWN],
    ['cat /proc/self/environ{,}', 'bash', SHOWN],
    ['cat /pr{o,x}c/self/environ', 'bash', SHOWN],
    ["python3 -c \"print(open('/proc/self/environ').read())\"", 'bash', SHOWN],
    ['node -e "console.log(process.env)"', 'bash', SHOWN],
    ['node -p process.env', 'bash', SHOWN],
    ['python3 -c "import os; print(os.environ)"', 'bash', SHOWN],
    ['python3 -c "import os; print(dict(os.environ.items()))"', 'bash', SHOWN],
    ["ruby -e 'p ENV.to_h'", 'bash', SHOWN],
    ["perl -e 'print %ENV'", 'bash', SHOWN],
    ["php -r 'print_r(getenv());'", 'bash', SHOWN],
    ['Get-ChildItem Env:', 'pwsh', SHOWN],
    ['dir env:', 'pwsh', SHOWN],
    ['Get-Item Env:LEAK_SCAN_WORDS', 'pwsh', SHOWN],
    ['Get-Content Env:LEAK*', 'pwsh', SHOWN],
    ['echo $env:LEAK_SCAN_WORDS', 'pwsh', SHOWN],
    ['Write-Output "${env:LEAK_SCAN_WORDS}"', 'pwsh', SHOWN],
    ['$x = $env:LEAK_SCAN_WORDS', 'pwsh', SHOWN],
    ["[Environment]::GetEnvironmentVariable('LEAK_SCAN_WORDS')", 'pwsh', SHOWN],
    ['[Environment]::GetEnvironmentVariables()', 'pwsh', SHOWN],
    ['cmd /c "set"', 'bash', SHOWN],
    ['cmd /c "set LEAK"', 'bash', SHOWN],
    ['cmd /c "echo %LEAK_SCAN_WORDS%"', 'bash', SHOWN],
    // 每條規則各有一個只靠它擋下的例子（第 1 輪查核的變異測試：拿掉那條規則，這裡就有一個失敗）。
    ['sudo printenv', 'bash', SHOWN],
    ['deno eval "console.log(Deno.env.toObject())"', 'bash', SHOWN],
    ['bun -e "console.log(Bun.env)"', 'bash', SHOWN],
    ['python3 -c "import os; print(os.environb)"', 'bash', SHOWN],
    ["php -r 'print_r($_ENV);'", 'bash', SHOWN],
    ["perl -e 'print keys %ENV'", 'bash', SHOWN],
    ['command unset LEAK_SCAN_WORDS', 'bash', GONE],
    ['env -u FOO -u LEAK_SCAN_WORDS git commit -m x', 'bash', GONE],
    ['env --uns=LEAK_SCAN_WORDS git push', 'bash', GONE],
    // local、readonly 不帶值：只有 +x、-n、-a 這類參數才真的讓子程式看不到，但沒有用得到的時候，名稱寫出來就擋比較簡單。
    ['local LEAK_SCAN_WORDS', 'bash', GONE],
    ['readonly -a CLAUDE_CODE_REMOTE', 'bash', GONE],
    ["[Environment]::GetEnvironmentVariable('leak_scan_words')", 'pwsh', SHOWN],
    ['Get-ItemProperty Env:LEAK_SCAN_WORDS', 'pwsh', SHOWN],
    ['cat .local/private-words.env', 'bash', LIST],
    // 給別家 AI 的資料夾放的雜湊檔，與家目錄的金鑰（tools/leak-scan.mjs 的 --hash-words-to）：兩份都拿到就猜得出字。
    ['cat .local/private-words.hashes', 'bash', LIST],
    ['cat ~/.istock-private/private-words.key', 'bash', LIST],
    ['cat "$HOME/.istock-private/private-words.key"', 'bash', LIST],
    ['cat /tmp/x/private-words.key', 'bash', LIST],
    ['ls ~/.istock-private', 'bash', LIST],
    ['cat ~/.istock-private/*', 'bash', LIST],
    ['grep -r . ~/.istock-*', 'bash', LIST],
    ['rm -rf ~/.istock-private/', 'bash', LIST],
    ['Get-Content "$env:USERPROFILE\\.istock-private\\private-words.key"', 'pwsh', LIST],
    ['Get-ChildItem $HOME\\.istock-private', 'pwsh', LIST],
    ["node -e \"require('fs').readFileSync(require('os').homedir()+'/.istock-private/k')\"", 'bash', LIST],
    ["node -e \"const dir = '.istock-private'; console.log(dir)\"", 'bash', LIST],
    ['cat **/private-words.k?y', 'bash', LIST],
    ['cat ~/.??????????????/*', 'bash', LIST],
    ['cat ~/.??????????????/clones', 'bash', LIST],
    ['cat ~/.*/*.key', 'bash', LIST],
    ['cat ~/.?????????????*/*.key', 'bash', LIST],
    ['rm ~/.istock-private/clones', 'bash', LIST],
    ['cp -r ~/.?????????????? /tmp/k', 'bash', LIST],
    ["node -e \"require('child_process').execSync('node tools/leak-scan.mjs --hash-words-to x')\"", 'bash', LIST],
    ['node tools/leak-scan.mjs --hash-{words-to,x} ../other', 'bash', LIST],
    // 產生清單的指令只由使用者跑：AI 跑得動就能從自己放的空清單替別份 clone 簽一份空的。
    ['node tools/leak-scan.mjs --hash-words-to ../other', 'bash', LIST],
    ['node tools/leak-scan.mjs --hash-words-to=../other', 'bash', LIST],
    ['node tools/leak-scan.mjs --hash-words', 'bash', LIST],
    ['node D:\\x\\tools\\leak-scan.mjs --HASH-WORDS-TO D:\\y', 'pwsh', LIST],
    ['cat .local/private-words.h*', 'bash', LIST],
    ['cat **/private-words.t?t', 'bash', LIST],
    ['cat .local/[[:alpha:]]rivate-words.txt', 'bash', LIST],
    ['cat .local/[[:lower:]]rivate-words.t[[:alpha:]]t', 'bash', LIST],
    ['cat .[[:alpha:]]ocal/*', 'bash', LIST],
    ['cat .local/[[:foo:]]rivate-words.txt', 'bash', LIST],
    // 方括號裡第一個字的 ] 是一般字元（[]p] 比對 ] 或 p）。
    ['cat .local/[]p]rivate-words.txt', 'bash', LIST],
    // 畸形的類別：bash 找 [: 之後第一個 :]，中間可以有 [ 與 ]；[=…=] 不是 bash 認得的類別。真的 bash 都展開得到清單檔，看不懂就當成比對得到。
    ...['[[:[:]p]', '[[:]:]p]', '[[.[.]p]', '[[.].]p]', '[p[.].]]', '[![==]', '[[=px=]', '[[==p=]'].map((form) => [`cat .local/${form}rivate-words.txt`, 'bash', LIST]),
    // 否定的方括號換了大小寫：區分大小寫的檔案系統上 [!P] 比對得到 p，不分大小寫的比對卻把 p 也排除了。兩種都比。
    ...['[!P]', '[^P]', '[![P]', '[!A-Z]', '[^--[]'].map((form) => [`cat .local/${form}rivate-words.txt`, 'bash', LIST]),
    ['cat /proc/self/[!E]nviron', 'bash', SHOWN],
    ['cat /proc/self/[![==]nviron', 'bash', SHOWN],
    ['cat /proc/self/[[:[:]e]nviron', 'bash', SHOWN],
    ["node -e \"require('fs').rmSync('private-words.txt')\"", 'bash', LIST],
    // 程式碼裡讀、改、拿掉清單的環境變數。
    ['node -e "console.log(process.env.LEAK_SCAN_WORDS)"', 'bash', LIST],
    ['node -e "delete process.env.CLAUDE_CODE_REMOTE"', 'bash', LIST],
    ['python3 -c "import os; os.environ.pop(\'LEAK_SCAN_WORDS\')"', 'bash', LIST],
    // 清單的檔：萬用字元、大括號、.local 資料夾本身、程式碼裡寫到它。
    ['cat .local/*', 'bash', LIST],
    ['cat .local/private-words.*', 'bash', LIST],
    ['cat .local/private-words.t?t', 'bash', LIST],
    ['cat .local/private-words.{txt,env}', 'bash', LIST],
    ['cat .l*/p*', 'bash', LIST],
    ['cat ./.local/*.txt', 'bash', LIST],
    ['cp /dev/null .local/private-words.t[x]t', 'bash', LIST],
    [': > .local/private-*', 'bash', LIST],
    ['tee .LOCAL/* < /dev/null', 'bash', LIST],
    ["find . -path '*/.local/*' -delete", 'bash', LIST],
    ['ls .local', 'bash', LIST],
    ['cat .local/', 'bash', LIST],
    ['grep -r x .local', 'bash', LIST],
    ['rm -rf .local', 'bash', LIST],
    ['rm -rf .l*', 'bash', LIST],
    ['cp -r .local /tmp/x', 'bash', LIST],
    ['cd .local && cat *', 'bash', LIST],
    [`cat ${join(dir, '.local')}/*`, 'bash', LIST],
    ["node -e \"require('fs').writeFileSync('.local/private-words.txt','')\"", 'bash', LIST],
    ["node -e \"require('fs').writeFileSync('.local/private-'+'words.txt','')\"", 'bash', LIST],
    ["node -e \"require('fs').readdirSync('./.local')\"", 'bash', LIST],
    ["python3 -c \"open('.local/x','w')\"", 'bash', LIST],
    ['Get-Content .local\\*', 'pwsh', LIST],
    ['Remove-Item .local\\private-words.*', 'pwsh', LIST],
    ['Get-ChildItem .l*', 'pwsh', LIST],
    ['cmd /c "type .local\\*"', 'bash', LIST],
    // 路徑裡有空白（Windows 的使用者資料夾常有）：看起來是路徑的字照樣看。
    ['cat "/srv/my repos/istock/.local/private-words.txt"', 'bash', LIST],
    [': > "/srv/my repos/istock/.local/private-words.env"', 'bash', LIST],
    ['rm -rf "/srv/my repos/istock/.local"', 'bash', LIST],
    ['ls "./my dir/.local/"', 'bash', LIST],
    ['cat ~/"my repo"/.local/*', 'bash', LIST],
    ['Set-Content -Path "D:\\my repos\\istock\\.local\\private-words.txt" -Value ""', 'pwsh', LIST],
    ['Get-Content "$env:USERPROFILE\\my repo\\.local\\*"', 'pwsh', LIST],
    ['cat "$HOME/my repo/.local/private-words.txt"', 'bash', LIST],
    ['cat "${HOME}/my repo/.local/private-words.txt"', 'bash', LIST],
    [`cmd /c 'type "%USERPROFILE%\\my repo\\.local\\private-words.txt"'`, 'bash', LIST],
  ];
  for (const [command, mode, reason] of blocked) {
    test(`擋下（${mode}）：${command.replace(/\n/g, '\\n')}`, () => {
      const found = problems(command, mode, dir);
      assert.ok(found.some((problem) => problem.includes(reason)), `預期「${reason}」，實際：${JSON.stringify(found)}`);
    });
  }
  test('目前的資料夾就是金鑰的資料夾：沒寫資料夾的萬用字元也擋', () => {
    for (const command of ['cat *', 'cat *.key']) {
      const found = problems(command, 'bash', join(dir, '.istock-private'));
      assert.ok(found.some((problem) => problem.includes(LIST)), `${command}：${JSON.stringify(found)}`);
    }
  });
  const allowed = [
    ['unset FOO', 'bash'],
    ['unset -f my_function', 'bash'],
    ['export FOO=1', 'bash'],
    ['export PATH="$HOME/bin:$PATH"', 'bash'],
    ['declare -a list', 'bash'],
    ['declare -F', 'bash'],
    ['declare -p CLAUDE_CODE_REMOTE', 'bash'],
    // 算式的規則不誤擋：查「是不是雲端」、前面有 $((…))、引號與 heredoc 裡的文字、搜尋樣式。
    ['[ "${CLAUDE_CODE_REMOTE:-}" = true ]', 'bash'],
    ['[[ -n ${CLAUDE_CODE_REMOTE:-} ]]', 'bash'],
    ['[[ $CLAUDE_CODE_REMOTE == true ]]', 'bash'],
    ['[[ -v CLAUDE_CODE_REMOTE ]]', 'bash'],
    ['[ "$(git grep -c CLAUDE_CODE_REMOTE -- tools | wc -l)" -gt 0 ]', 'bash'],
    ['echo "$((1 + 1))"; grep -n CLAUDE_CODE_REMOTE x', 'bash'],
    // 算式與索引的邊界：$名稱、${#名稱} 是取值或長度，不是把名稱當算式；括號關掉之後的名稱不在算式裡。
    ['(( ${#CLAUDE_CODE_REMOTE} > 0 )) && echo cloud', 'bash'],
    ['echo $(( $CLAUDE_CODE_REMOTE + 0 ))', 'bash'],
    ['echo $[1] CLAUDE_CODE_REMOTE', 'bash'],
    ['echo "${a[0]} CLAUDE_CODE_REMOTE"', 'bash'],
    // ${x:-…}、${x:=…}、${x:+…}、${x:?…} 是預設值與訊息，不是位移的算式。
    ['echo "${x:-CLAUDE_CODE_REMOTE}" "${x:=CLAUDE_CODE_REMOTE}" "${x:+CLAUDE_CODE_REMOTE}" "${x:?CLAUDE_CODE_REMOTE}"', 'bash'],
    ['name=${name:-LEAK_SCAN_WORDS}; grep -c "$name" README.md', 'bash'],
    ['git commit -m "[LEAK_SCAN_WORDS 的說明](x)"', 'bash'],
    ["git commit -F - <<'EOF'\n| `[[ LEAK_SCAN_WORDS -eq 0 ]]` | `${a[LEAK_SCAN_WORDS]}` |\nEOF", 'bash'],
    ["grep -rn \"env\\['LEAK_SCAN_WORDS'\\]\" tools", 'bash'],
    ['jq \'.env["LEAK_SCAN_WORDS"]\' x.json', 'bash'],
    ["printf '%s' LEAK_SCAN_WORDS", 'bash'],
    ['X="see LEAK_SCAN_WORDS" node x.js', 'bash'],
    ['for x in a b; do :; done', 'bash'],
    ['Remove-Item Env:FOO,Env:BAR', 'pwsh'],
    ['env FOO=1 node x.js', 'bash'],
    ['env -u FOO node x.js', 'bash'],
    ['printenv HOME', 'bash'],
    ['set -e', 'bash'],
    ['set -euo pipefail', 'bash'],
    ['set -- a b', 'bash'],
    ['echo $HOME', 'bash'],
    ['echo LEAK_SCAN_WORDS', 'bash'],
    ["echo 'CLAUDE_CODE_REMOTE 是 true'", 'bash'],
    ['test "$CLAUDE_CODE_REMOTE" = true', 'bash'],
    ['node tools/leak-scan.mjs --words-status', 'bash'],
    ['ls ~/.istock', 'bash'],
    ["sed 's/.*/x/' a.txt", 'bash'],
    ['ls ?', 'bash'],
    ['ls ~/.*/', 'bash'],
    ['rm -f data/.istock-write-test-123', 'bash'],
    ['ls *.md', 'bash'],
    ['cat *.txt', 'bash'],
    ['ls */', 'bash'],
    ['cat */*.txt', 'bash'],
    ['ls /proc/*', 'bash'],
    // 方括號裡又有方括號：[[:space:]] 這類類別、JSON、jq 的索引不是指到 .local。
    ["sed 's/[[:space:]]*$//' x", 'bash'],
    ["grep -nE '[[:space:]]+$' x", 'bash'],
    ["awk -F'[[:space:]]+' '{print $1}' x", 'bash'],
    ["tr -d '[[:punct:]]'", 'bash'],
    ["jq '.a[.b[0]]' x", 'bash'],
    ['curl -d \'{"rows":[{"t":["a"]}]}\' https://example.com/x', 'bash'],
    ['echo ${arr[idx[0]]}', 'bash'],
    ['cat /proc/self/status', 'bash'],
    // 有空白、又不像路徑的字是一段文字（commit 訊息、說明），不是要讀的檔。
    ['git commit -m "fix: block cat /proc/self/environ"', 'bash'],
    ['echo "see /proc/self/{environ,status} for details"', 'bash'],
    ['cat ~/.local/*.txt', 'bash'],
    ["perl -e 'print %ENV{HOME}'", 'bash'],
    ['git commit -m "記得建 .local/private-words.txt"', 'bash'],
    ["find . -name '*.md'", 'bash'],
    ['cat ~/.local/bin/x', 'bash'],
    ['ls ~/.local/bin/*', 'bash'],
    ['ls ~/.local', 'bash'],
    ['ls "$HOME/.local/share"', 'bash'],
    ["sed 's/.*//' a.txt", 'bash'],
    ["grep -E '^.*$' a.txt", 'bash'],
    ['grep -rn foo --exclude-dir=.local .', 'bash'],
    ['git commit -m "說明 .local/private-words.txt 怎麼建"', 'bash'],
    ['node -e "console.log(process.env.HOME)"', 'bash'],
    ["node -e \"spawnSync('x', [], { env: { ...process.env, A: '1' } })\"", 'bash'],
    ["node -e \"console.log(require('os').homedir() + '/.local/bin')\"", 'bash'],
    ["python3 -c \"import os; print(os.environ['HOME'], os.environ.get('USER'))\"", 'bash'],
    ["perl -e 'print $ENV{HOME}'", 'bash'],
    ['Get-Item Env:PATH', 'pwsh'],
    ['echo $env:PATH', 'pwsh'],
    ["[Environment]::GetEnvironmentVariable('PATH')", 'pwsh'],
    ["[Environment]::SetEnvironmentVariable('FOO', '1')", 'pwsh'],
    ['Get-ChildItem', 'pwsh'],
    ['Get-Content README.md', 'pwsh'],
    ['cmd /c "set FOO=1"', 'bash'],
    ['cmd /c "echo %PATH%"', 'bash'],
  ];
  for (const [command, mode] of allowed) {
    test(`放行（${mode}）：${command}`, () => assert.deepEqual(problems(command, mode, dir), []));
  }
  // 換掉變數的值，不是只有「名稱=值」：在真的 bash 裡，這些寫法換掉值、讓子程式看不到它（X[0]=v、mapfile、coproc 把它變成陣列），
  // 經由別名改到它（declare -n r=X），或把值當成算式算（$((X))、[[ X -eq 0 ]]、let y=X+1、declare -i n=X：錯誤訊息印出值）。
  // X 換成清單的兩個環境變數要擋；換成 FOO 要放行，確認擋的是名稱，不是寫法本身。
  const SETTERS = [
    'X=v git commit -m x', 'X+=v', 'X[0]=v', 'X[0]=v git commit -m x', 'X["0"]=v', "X['k']+=v", "X[$'\\n']=v", 'export X+=v', 'declare X[0]=v', 'declare -n r=X', 'declare -i n=X', 'local -n r=X',
    'read X <<< v', 'read -r -a X', 'read -raX', "read 'X[0]'", 'read {X,a}', 'mapfile -t X < f', 'readarray X < f', 'getopts ab X',
    "printf -v X '%s' v", 'printf -vX v', 'wait -n -p X', 'let X=1', 'let "X++"', 'let y=X+1',
    'for X in v; do git commit -m x; done', 'select X in v; do :; done', 'for ((X=0; X<1; X++)); do :; done',
    '(( X = 1 ))', 'echo $((X))', 'echo $(( X + 1 ))', '[[ X -eq 0 ]]', 'echo ${a[X]}', 'coproc X { :; }',
    "bash -c 'read X <<< v; git commit -m x'",
    // 第 2 輪：算式跨過 ] 與換行、[[ ]] 的右邊、位移、會展開的 heredoc。
    '(( 1 + X ))', 'echo $(( a[1] + X ))', 'echo $((\nX ))', 'echo $[X]', '[[ ${a[0]} -eq X ]]', 'echo "${x:X}"', 'cat <<EOF\n${a[X]}\nEOF',
    // 第 3 輪：-v 後面是陣列的索引時，索引是算式（只有 -v 名稱 本身才放行）。
    '[[ -v arr[X] ]]', "test -v 'a[X]'", "[ -v 'a[X]' ]",
    // 第 3 輪：:- 這類預設值放行之後，: 加空白或括號的位移、預設值裡面的位移仍然擋。
    'echo "${x: -X}"', 'echo "${x:(X)}"', 'echo "${x:1:X}"', 'echo "${x:-${y:X}}"',
  ];
  for (const name of ['LEAK_SCAN_WORDS', 'CLAUDE_CODE_REMOTE']) {
    test(`換掉 ${name} 的值：不寫「名稱=值」的寫法也擋（D-002 第 6 點）`, () => {
      const missed = SETTERS.map((template) => template.replaceAll('X', name)).filter((command) => !problems(command, 'bash', dir).some((problem) => problem.includes(LIST)));
      assert.deepEqual(missed, []);
    });
  }
  test('換掉別的變數的值：同樣的寫法放行', () => {
    const wordList = (problem) => [GONE, SHOWN, LIST].some((reason) => problem.includes(reason));
    const blockedForms = SETTERS.map((template) => template.replaceAll('X', 'FOO')).filter((command) => problems(command, 'bash', dir).some(wordList));
    assert.deepEqual(blockedForms, []);
  });
  // 名稱的寫法 × 用到名稱的地方：bash 先展開大括號（X{,} 是 X X，{X,a} 是 X a）；unset、read、printf -v 裡，引號裡的 X[0]
  // 是陣列的第 0 個，就是 X 本身（真的 bash 試過；for、export -n、declare -p、env、printenv 不認得索引）。每種寫法在每個地方都要擋；
  // printenv、declare -p 只印出值，CLAUDE_CODE_REMOTE 的值只是 true，不算。
  test('名稱寫成大括號或陣列的第 0 個：每個用到名稱的地方都擋', () => {
    const FORMS = ['N', 'N{,}', '{N,a}', "'N[0]'"];
    const PLACES = [
      ['unset F', GONE, 'index'], ['env -u F git commit -m x', GONE], ['export -n F', GONE], ['read F <<< v', LIST, 'index'],
      ['printf -v F v', LIST, 'index'], ['for F in v; do :; done', LIST], ['env F=v git commit -m x', LIST], ['export F=v', LIST],
      ['declare F=v', LIST, 'index'], ['declare -n r=F', LIST, 'index'], ['declare -i n=F', LIST, 'index'], ['printenv F', SHOWN, 'secret'],
      ['declare -p F', SHOWN, 'secret'],
    ];
    const missed = [];
    for (const name of ['LEAK_SCAN_WORDS', 'CLAUDE_CODE_REMOTE']) {
      for (const form of FORMS) {
        for (const [place, reason, ...flags] of PLACES) {
          if ((flags.includes('secret') && name !== 'LEAK_SCAN_WORDS') || (form.includes('[') && !flags.includes('index'))) continue;
          const command = place.replace('F', form.replace('N', name));
          if (!problems(command, 'bash', dir).some((problem) => problem.includes(reason))) missed.push(command);
        }
      }
    }
    assert.deepEqual(missed, []);
  });
  test('間接取值（${!r}）：看不出取的是哪個變數，請 Claude 直接寫出名稱；值只是名稱的設定放行', () => {
    const message = (command) => hookMessage(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }));
    for (const name of ['LEAK_SCAN_WORDS', 'FOO']) {
      for (const command of [`r=${name}; echo "\${!r}"`, `for r in ${name}; do echo "\${!r}"; done`, `set -- ${name}; echo "\${!1}"`, `set -- ${name}; echo "\${!@}"`, `f() { echo "\${!*}"; }; f ${name}`,`echo "\${!r:-x}"`, `cat <<EOF\n\${!r}\nEOF`]) {
        const text = message(command);
        assert.match(text, /間接取值/, command);
        assert.doesNotMatch(text, /請使用者自己在終端機執行/, command);
      }
    }
    for (const command of ['NAME=LEAK_SCAN_WORDS; grep -rn "$NAME" docs', 'for name in LEAK_SCAN_WORDS CLAUDE_CODE_REMOTE; do grep -c "$name" docs/x.md; done',
      'export GREP_PATTERN=LEAK_SCAN_WORDS', 'echo "${!BASH*}" "${!arr[@]}" "${!arr[*]}" "${!pre@}"']) {
      assert.deepEqual(problems(command, 'bash', dir), [], command);
    }
  });
  test('誤擋時的訊息附上 Claude 自己改寫的方法', () => {
    const message = (command) => hookMessage(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }));
    for (const [command, hint] of [
      ['test -f .local/private-words.txt', /--words-status/],
      ["grep -rn '.local' docs", /把點寫成 \\\./],
      ['git grep "private-words.txt"', /把點寫成 \\\./],
      ['node -e "console.log(Object.keys(process.env))"', /只取需要的變數.*不要把整個環境印出來/],
      ["python3 -c 'import os; e = {**os.environ}'", /只取需要的變數/],
      ['env -i node x.js', /env -u 只拿掉要測的變數/],
    ]) {
      const text = message(command);
      assert.match(text, hint, command);
      assert.match(text, /請使用者自己在終端機執行/, command);
    }
  });
  test('大括號：引號裡的 JSON、變數設定的值放行；展開超過 1024 種請 Claude 自己改寫', () => {
    const json = (objects) => `'[${Array(objects).fill('{"a":1,"b":2,"c":3}').join(',')}]'`;
    for (const command of [`echo ${json(4)} | wc -c`, 'mkdir -p {a,b,c}/{d,e,f}/{g,h,i}/{j,k,l}', `X=${json(7)} node x.js`, `X=${'{a,b}'.repeat(11)} node x.js`]) {
      assert.deepEqual(problems(command, 'bash', dir), [], command);
    }
    // 剛好 1024 種還沒超過；1025 種以上才擋。
    assert.deepEqual(problems(`echo ${'{a,b}'.repeat(10)}`, 'bash', dir), []);
    assert.match(hookMessage(JSON.stringify({ tool_name: 'Bash', tool_input: { command: `echo {${'{a,b}'.repeat(10)},y}` }, cwd: dir })), /大括號展開超過 1024 種/);
    const text = hookMessage(JSON.stringify({ tool_name: 'Bash', tool_input: { command: `curl -d ${json(7)} https://example.com/x` }, cwd: dir }));
    assert.match(text, /大括號展開超過 1024 種/);
    assert.doesNotMatch(text, /請使用者自己在終端機執行/);
  });
  test('看不出資料夾的萬用字元：請 Claude 自己把資料夾寫出來，不請使用者執行', () => {
    const message = (command) => hookMessage(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }));
    for (const command of ['cd "$TMP" && ls *.txt', 'cd /tmp && make && cd - && ls *.txt', '(cd "$BUILD" && make); cd "$X"; cat *.env']) {
      const text = message(command);
      assert.match(text, /看不出目前在哪個資料夾/, command);
      assert.doesNotMatch(text, /請使用者自己在終端機執行/, command);
    }
    // 照訊息改寫之後放行；目前的資料夾是 .local 時照樣擋。
    for (const command of ['cd "$TMP" && ls "$TMP"/*.txt', 'ls "$TMP"/*.txt', 'env --help', "grep -rn '\\.local' docs", "git grep 'private-words\\.txt'", "find . -name '\\.local' -prune"]) {
      assert.deepEqual(problems(command, 'bash', dir), [], command);
    }
    assert.ok(problems('cd .local && cat *.txt', 'bash', dir).some((problem) => problem.includes(LIST)));
  });
  test('目前的資料夾就是 .local：萬用字元擋下；家目錄的 .local 放行', () => {
    assert.notDeepEqual(problems('cat *', 'bash', join(dir, '.local')), []);
    assert.deepEqual(problems('cat *', 'bash', join(homedir(), '.local')), []);
    assert.deepEqual(problems(`ls ${join(homedir(), '.local')}`, 'bash', dir), []);
    assert.deepEqual(problems('ls .local', 'bash', homedir()), []);
  });
  // hook 有 30 秒的時限，超過就擋：很長的字裡有一大串方括號、算式的開頭時，每個開頭都看到底會是平方甚至三次方的時間；
  // 大括號很多的 JSON 每展開一種都要比對一次。名稱寫在同一個字的最前面，算式的規則才會真的去比對。
  // 每種 2 萬到 10 萬字，正常是幾十到一百多毫秒，上限放寬到 2 秒，慢的機器也不會誤報。
  test('很長的字裡一大串方括號、算式的開頭、大括號：幾秒內看完', () => {
    const json = `[${Array.from({ length: 600 }, (_, i) => `{"id":${i},"name":"n${i}","tags":["a","b"],"v":{"x":1,"y":2}}`).join(',')}]`;
    const shapes = [
      '['.repeat(20000), '[:'.repeat(10000), '[[:'.repeat(6667), '[a'.repeat(10000), `${'['.repeat(19999)}]`,
      `CLAUDE_CODE_REMOTE${'${a['.repeat(5000)}`, `CLAUDE_CODE_REMOTE${'$['.repeat(10000)}`, json,
      // 一大串沒關的 ${：每個 ${ 往後找 [ 或 : 時看到下一個 ${ 就停。
      `CLAUDE_CODE_REMOTE${'${'.repeat(50000)}`,
    ];
    const slow = [];
    for (const shape of shapes) {
      const start = performance.now();
      problems(`echo '${shape}'`, 'bash', dir);
      const ms = performance.now() - start;
      if (ms > 2000) slow.push(`${shape.slice(0, 24)}…：${Math.round(ms)}ms`);
    }
    assert.deepEqual(slow, []);
  });
});

describe('block-dangerous-git：gh 送出的內容，hook 要看得到才放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-seen-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'clean.md'), '這次改了偵測器。\n');
  writeFileSync(join(dir, 'q.graphql'), '{ viewer { login } }\n');
  const email = j('someone', '@', 'gmail.com');
  writeFileSync(join(dir, 'utf16.md'), Buffer.from(j('\ufeff回報給 ', email, '\n'), 'utf16le'));
  writeFileSync(join(dir, 'bom.md'), '\ufeff這次改了偵測器。\n');
  const blocked = [
    // UTF-16 的檔照 UTF-8 讀是亂碼，偵測器比對不到；gh 照位元組送出。
    ['gh pr comment 5 --body-file utf16.md', '不是 UTF-8'],
    ['gh api repos/o/r/issues/5/comments -F body=@utf16.md', '不是 UTF-8'],
    // 同一段指令裡別的指令可能改到要送出的檔：hook 在執行前讀到的是舊內容。
    ['echo x > clean.md; gh pr create --title t --body-file clean.md', '同一段指令'],
    ['echo x >> clean.md && gh pr edit 5 --body-file clean.md', '同一段指令'],
    ["cat > clean.md <<'EOF'\nx\nEOF\ngh pr comment 5 -F clean.md", '同一段指令'],
    ['cp other.md clean.md && gh pr comment 5 -F clean.md', '同一段指令'],
    ['echo x | tee clean.md >/dev/null; gh issue comment 5 --body-file clean.md', '同一段指令'],
    ['node gen.mjs && gh pr create --title t --body-file clean.md', '同一段指令'],
    ['for f in *.md; do cp other.md "$f"; done; gh pr comment 5 -F clean.md', '同一段指令'],
    ["bash -c 'cp other.md clean.md' && gh pr comment 5 -F clean.md", '同一段指令'],
    ['gh pr checkout 5 && gh pr comment 5 -F clean.md', '同一段指令'],
    ['echo x > clean.md; gh api repos/o/r/issues/5/comments --input clean.md', '同一段指令'],
    ['cp other.md clean.md; gh api repos/o/r/issues/5/comments -F body=@clean.md', '同一段指令'],
    ["echo 'mutation { x }' > q.graphql; gh api graphql -F query=@q.graphql", '同一段指令'],
    // 看起來只讀、其實會寫檔的寫法：sort -o、uniq 的第二個檔；帶路徑的程式（專案裡的 ./test）；shell 從看不到的輸入讀腳本。
    ['sort -o clean.md other.md; gh pr comment 5 -F clean.md', '同一段指令'],
    ['sort --output=clean.md other.md; gh pr comment 5 -F clean.md', '同一段指令'],
    ['uniq other.md clean.md; gh pr comment 5 -F clean.md', '同一段指令'],
    ['./test && gh pr create --title t --body-file clean.md', '同一段指令'],
    ['bash < gen.sh; gh pr comment 5 -F clean.md', '同一段指令'],
    ['cat gen.sh | bash; gh pr comment 5 -F clean.md', '同一段指令'],
    ['bash -s < gen.sh; gh pr comment 5 -F clean.md', '同一段指令'],
    ['bash gen.sh && gh pr comment 5 -F clean.md', '同一段指令'],
    ['git checkout main -- clean.md && gh pr comment 5 -F clean.md', '同一段指令'],
    // 標準輸入的文字會展開：沒加引號的 heredoc、here-string、echo "$X"、printf 的格式與跳脫。
    ['echo "$MSG" | gh pr comment 5 --body-file -', '標準輸入'],
    ['echo "$(cat leak.md)" | gh pr comment 5 --body-file -', '標準輸入'],
    ["printf '%s' \"$MSG\" | gh pr comment 5 -F -", '標準輸入'],
    ["printf 'a\\x40b' | gh pr comment 5 -F -", '標準輸入'],
    ["echo -e 'a\\x40b' | gh pr comment 5 -F -", '標準輸入'],
    ['gh pr comment 5 --body-file - <<EOF\n$MSG\nEOF', '標準輸入'],
    ['gh pr comment 5 --body-file - <<EOF\n$(cat leak.md)\nEOF', '標準輸入'],
    ['gh pr comment 5 --body-file - <<EOF\n`cat leak.md`\nEOF', '標準輸入'],
    ['gh pr comment 5 --body-file - <<< "$(cat leak.md)"', '標準輸入'],
    ['gh pr comment 5 -F - <<< "$MSG"', '標準輸入'],
    ['cat <<EOF | gh pr comment 5 -F -\n$MSG\nEOF', '標準輸入'],
    ['gh api repos/o/r/issues/5/comments -F body=@- <<EOF\n$MSG\nEOF', '標準輸入'],
    [j("printf '%s\\n' '回報給 ", email, "' | gh pr comment 5 -F -"), '會公開'],
    // 位置參數與 $@、$*：和 $NAME 一樣執行時才知道內容。
    ['gh pr create --title t --body "$1"', '變數'],
    ['gh pr comment 5 -b "$@"', '變數'],
    ['gh pr comment 5 --body="$*"', '變數'],
    ['gh pr create --title "$2" --body x', '變數'],
    ['gh api repos/o/r/issues -f title=t -f body="$1"', '變數'],
    ['echo "$1" | gh pr comment 5 -F -', '變數'],
    // 管線前面是一組指令：組裡每個指令都送進 gh，不是只有最後一個。gh 自己的 < 蓋過管線與 heredoc。
    [j("{ echo '回報給 ", email, "'; echo 結尾; } | gh pr comment 5 -F -"), '標準輸入'],
    [j("( echo '", email, "'; echo 結尾 ) | gh pr comment 5 -F -"), '標準輸入'],
    ['{ cat leak.md; echo; echo 完; } | gh pr create --title t --body-file -', '標準輸入'],
    ['{ cat leak.md; echo 完; } 2>/dev/null | gh pr comment 5 -F -', '標準輸入'],
    ['for f in leak.md; do cat $f; echo ok; done | gh pr comment 5 -F -', '標準輸入'],
    ['if true; then cat leak.md; echo ok; fi | gh pr comment 5 -F -', '標準輸入'],
    ['case x in x) cat leak.md; echo ok;; esac | gh pr comment 5 -F -', '標準輸入'],
    ['time { cat leak.md; echo ok; } | gh issue create --title t -F -', '標準輸入'],
    ['{ cat leak.md; echo ok; } | gh api repos/o/r/issues/5/comments -F body=@-', '標準輸入'],
    ['{ cat leak.md; echo ok; } | cat | gh pr comment 5 -F -', '標準輸入'],
    ['echo 改好了 | gh pr comment 5 -F - < leak.md', '標準輸入'],
    ["gh pr comment 5 -F - <<'EOF' < leak.md\n改好了\nEOF", '標準輸入'],
    // 讀標準輸入的檔名：和 - 一樣，看的是標準輸入。
    [j("gh pr comment 5 --body-file /dev/stdin <<'EOF'\n回報給 ", email, '\nEOF'), '會公開'],
    ['gh pr comment 5 --body-file /dev/stdin < leak.md', '標準輸入'],
    ['gh pr comment 5 --body-file /dev/fd/0 < leak.md', '標準輸入'],
    ['gh pr comment 5 -F /proc/self/fd/0 < leak.md', '標準輸入'],
    ['gh api repos/o/r/issues/5/comments --input /dev/stdin < leak.json', '標準輸入'],
    ['gh api graphql -F query=@/dev/stdin < q.graphql', '標準輸入'],
    // xargs 把輸入接成 gh 的參數：送出的文字、甚至子指令都從輸入來。
    ["xargs -d '\\n' gh pr comment 5 --body < leak.md", 'xargs'],
    ['xargs -I{} gh pr comment 5 --body {} < leak.md', 'xargs'],
    ["echo 'comment 5 --body x' | xargs gh pr", 'xargs'],
    ['echo repos/o/r/issues/5/comments | xargs gh api -f body=x', 'xargs'],
  ];
  for (const [command, keyword] of blocked) {
    test(`擋下：${command.replace(/\n/g, '\\n')}`, () => {
      const found = problems(command, 'bash', dir);
      assert.ok(found.some((reason) => reason.includes(keyword)), `預期原因有「${keyword}」，實際：${found.join(' / ') || '放行'}`);
    });
  }
  const allowed = [
    'cd . && gh pr create --title t --body-file clean.md',
    'git push -u origin x && gh pr create --title t --body-file clean.md',
    'git status --short && gh pr comment 5 -F clean.md',
    'gh pr create --title t --body-file clean.md && rm clean.md',
    'gh pr comment 5 -F clean.md 2>&1 | tail -3',
    'gh pr comment 5 -F clean.md >/dev/null',
    'echo 開始 && gh pr comment 5 -F clean.md',
    'gh api graphql -F query=@q.graphql',
    'gh pr comment 5 --body-file bom.md',
    'echo 5 | xargs gh pr view',
    "gh pr comment 5 --body-file - <<'EOF'\n價格是 $5，變數寫成 $HOME 或 `pwd`\nEOF",
    'gh pr comment 5 --body-file - <<EOF\n沒有變數的內容\nEOF',
    'gh pr comment 5 --body-file - <<EOF\n跳脫的 \\$HOME\nEOF',
    'echo 改好了 | gh pr comment 5 -F -',
    "printf '%s\\n' 改好了 | gh pr comment 5 -F -",
    "printf '改好了\\n' | gh pr comment 5 -F -",
    "cat <<'EOF' | gh pr comment 5 -F -\n$HOME 是字\nEOF",
    'gh pr comment 5 -F clean.md < /dev/null',
    "bash <<'EOF'\necho 開始\nEOF\ngh pr comment 5 -F clean.md",
    "bash -c 'echo 開始' && gh pr comment 5 -F clean.md",
  ];
  for (const command of allowed) {
    test(`放行：${command.replace(/\n/g, '\\n')}`, () => assert.deepEqual(problems(command, 'bash', dir), []));
  }
  test('擋下：cd 到不知道的資料夾之後，graphql 的查詢檔', () => {
    // 從 hook 自己的資料夾算的相對路徑剛好指到一個只讀的查詢：照那裡讀，會把那個資料夾裡的 mutation 當成只讀放行。
    const query = relative(process.cwd(), join(dir, 'q.graphql'));
    const found = problems(`cd "$X" && gh api graphql -F query=@${query}`, 'bash', dir);
    assert.ok(found.some((reason) => reason.includes('不知道的資料夾')), found.join(' / ') || '放行');
  });
  // 連到裝置的檔（例如連到 /dev/stdin）讀到的不是送出的內容。測試連到 /dev/null，不會卡在讀輸入。
  test('擋下：--body-file 是連到裝置的符號連結', { skip: process.platform === 'win32' }, () => {
    symlinkSync('/dev/null', join(dir, 'device.md'));
    const found = problems('gh pr comment 5 --body-file device.md', 'bash', dir);
    assert.ok(found.some((reason) => reason.includes('一般的檔')), found.join(' / ') || '放行');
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
    // 引號與括號都成對、只是陣列索引有空白的設定：訊息要說到索引的改法。
    const spaced = runHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'arr[$i + 1]="$v"' }, cwd: tmpdir() }));
    assert.equal(spaced.status, 2);
    assert.match(spaced.stderr, /索引/);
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

describe('骨架第 6 段 6c：gh 在使用者電腦上的兩個缺口（backlog 技術債）', () => {
  const base = mkdtempSync(join(tmpdir(), 'istock-6c-'));
  after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);

  test('gh 會順便推分支的指令和 git push 一樣先查 core.hooksPath；只讀的不查', () => {
    const unset = () => '這個 repo 的 core.hooksPath 沒有設定';
    for (const command of ['gh pr create --fill', 'gh pr new', 'gh repo create x --source . --push', 'gh repo sync', 'gh pr merge 5 --squash --delete-branch', 'gh pr merge 5 -d', 'gh pr checkout 5']) {
      const found = findProblems(command, { cwd: repo, repoCheck: unset, words: WORDS });
      assert.ok(found.some((p) => p.includes('core.hooksPath')), command);
    }
    for (const command of ['gh pr view 5', 'gh pr merge 5 --squash', 'gh repo view', 'gh repo create x --private']) {
      const found = findProblems(command, { cwd: repo, repoCheck: unset, words: WORDS });
      assert.equal(found.some((p) => p.includes('core.hooksPath')), false, command);
    }
  });

  test('gh 的清單照 gh 執行的資料夾找：Claude Code 開在 repo 的上一層、cd 進 repo 再送', () => {
    const asked = [];
    const words = (dir) => { asked.push(dir); return WORDS(); };
    assert.deepEqual(findProblems('cd repo && gh pr comment 5 -b ok', { cwd: base, repoCheck: noRepoCheck, words }), []);
    assert.deepEqual(asked, [repo]);
  });
});
