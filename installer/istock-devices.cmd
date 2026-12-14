@echo off
rem Used by the control panel's devices page (installer\istock-panel.ps1, installer/README.md step 16):
rem puts the pinned Node on PATH and runs tools\panel-devices.mjs, which prints one line of JSON
rem (a new pairing code, the paired devices, or the result of revoking one). No window, no pause.
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>nul || (echo {"ok":false,"error":"Node is not installed. See installer\\README.md step 10."} & exit /b 1)
for /f "usebackq delims=" %%d in (`node tools\toolchain.mjs install node`) do call set "PATH=%%d;%%PATH%%"
node tools\panel-devices.mjs %*
