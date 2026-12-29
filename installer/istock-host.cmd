@echo off
rem Used by the control panel for the always-on Linux host (installer\istock-panel.ps1): puts the pinned Node on
rem PATH and runs tools\panel-host.mjs, which talks JSON lines over stdin and stdout until stdin closes. No window, no pause.
rem The toolchain step reads from nul so that it cannot swallow the panel's requests.
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>nul || exit /b 1
for /f "usebackq delims=" %%d in (`node tools\toolchain.mjs install node ^<nul`) do call set "PATH=%%d;%%PATH%%"
node tools\panel-host.mjs %*
