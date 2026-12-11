@echo off
rem One-click start for the iStock server machine (installer/README.md step 15).
rem Double-click it (or a desktop shortcut to it). It puts the pinned Node on PATH,
rem then runs tools\start-server.mjs: starts the istock Windows service if it is stopped
rem and prints the server status. Extra arguments are passed through (for example --service istock-test).
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>nul || (echo Node is not installed. See installer\README.md step 10. & pause & exit /b 1)
for /f "usebackq delims=" %%d in (`node tools\toolchain.mjs install node`) do call set "PATH=%%d;%%PATH%%"
node tools\start-server.mjs %*
set "CODE=%ERRORLEVEL%"
echo.
pause
exit /b %CODE%
