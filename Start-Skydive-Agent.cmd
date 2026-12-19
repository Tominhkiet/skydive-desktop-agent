@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 20+ was not found in PATH. Please install Node.js from https://nodejs.org/
  pause
  exit /b 1
)
set "SKYDIVE_PORT=17890"
if exist "%~dp0.env" (
  for /f "usebackq tokens=1,* delims==" %%A in ("%~dp0.env") do (
    if /i "%%A"=="PORT" set "SKYDIVE_PORT=%%B"
  )
)
wscript.exe "%~dp0Start-Tray-Hidden.vbs"
echo Skydive Desktop Agent is starting in the Windows System Tray (http://127.0.0.1:%SKYDIVE_PORT%).
timeout /t 2 >nul
start "" "http://127.0.0.1:%SKYDIVE_PORT%/"
