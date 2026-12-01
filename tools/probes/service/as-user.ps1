# accounts.ps1 用一般帳號（代表使用者）跑的那一半：試讀 A、B 的檔，用 istock-admin 連。只寫「是、否」與結束代碼。
param([string]$Out, [string]$DataA, [string]$DataB, [string]$Repo, [string]$Node)
$ErrorActionPreference = 'Continue'
function Try-List([string]$Path) { try { [void][IO.Directory]::GetFileSystemEntries($Path); 'yes' } catch { 'no' } }
function Try-Read([string]$Path) { try { [void][IO.File]::ReadAllBytes($Path); 'yes' } catch { 'no' } }
function Admin([string]$Data) {
  # 錯誤訊息是 UTF-8 的中文：PowerShell 5.1 照系統的字碼頁讀會變亂碼，先改成 UTF-8。
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  $text = & $Node (Join-Path $Repo 'apps\server\src\admin-cli.ts') status --data-dir $Data 2>&1 | Out-String
  return @{ code = $LASTEXITCODE; text = $text }
}
$a = Admin $DataA
$b = Admin $DataB
[ordered]@{
  listA = Try-List $DataA
  vaultA = Try-Read (Join-Path $DataA 'vault.json')
  marketA = Try-Read (Join-Path $DataA 'market.sqlite')
  logsA = Try-List (Join-Path $DataA 'logs')
  keyA = Try-Read (Join-Path $DataA 'admin\admin.key')
  keyB = Try-Read (Join-Path $DataB 'admin\admin.key')
  adminA = $a.code
  adminAOut = $a.text
  adminB = $b.code
  adminBOut = $b.text
} | ConvertTo-Json | Set-Content -LiteralPath $Out -Encoding UTF8
