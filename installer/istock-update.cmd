@echo off
rem One-click update for the iStock server machine (D-008 point 6, installer/README.md step 12).
rem Double-click it (or a desktop shortcut to it). It puts the pinned Node and pnpm on PATH,
rem then runs "pnpm istock-update"; extra arguments are passed through (for example --dry-run).
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>nul || (echo Node is not installed. See installer\README.md step 10. & pause & exit /b 1)
for /f "usebackq delims=" %%d in (`node tools\toolchain.mjs install node pnpm`) do call set "PATH=%%d;%%PATH%%"
pnpm istock-update %*
set "CODE=%ERRORLEVEL%"
echo.
pause
exit /b %CODE%
