@echo off
rem One-click stop for the iStock server machine (installer/README.md step 16).
rem Double-click it (or a desktop shortcut to it). It puts the pinned Node on PATH,
rem then runs tools\stop-server.mjs: stops the istock Windows service (asks first during trading hours).
rem Extra arguments are passed through (for example --service istock-test, --yes).
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>nul || (echo Node is not installed. See installer\README.md step 10. & pause & exit /b 1)
for /f "usebackq delims=" %%d in (`node tools\toolchain.mjs install node`) do call set "PATH=%%d;%%PATH%%"
node tools\stop-server.mjs %*
set "CODE=%ERRORLEVEL%"
echo.
pause
exit /b %CODE%
