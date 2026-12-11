@echo off
rem Creates an "iStock" shortcut with the iStock icon on the desktop that opens the control panel
rem (installer/README.md step 16). Double-click it once; run it again to refresh the shortcut.
chcp 65001 >nul
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0istock-shortcut.ps1" %*
set "CODE=%ERRORLEVEL%"
echo.
pause
exit /b %CODE%
