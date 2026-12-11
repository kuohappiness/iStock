@echo off
rem iStock control panel (installer/README.md step 16): a small window showing whether the server
rem is running, with Start / Update / Stop buttons. Double-click it (or a desktop shortcut to it).
rem It opens installer\istock-panel.ps1 without a console window; this window closes right away.
rem Extra arguments are passed through (for example -Name istock-test).
start "" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0istock-panel.ps1" %*
