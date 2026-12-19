@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$root = (Get-Location).Path; foreach ($pf in @('data\tray.pid','data\server.pid')) { $fp = Join-Path $root $pf; if (Test-Path $fp) { try { $id = [int](Get-Content $fp | Select-Object -First 1); if ($id -gt 0) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue } } catch {}; Remove-Item $fp -Force -ErrorAction SilentlyContinue } }; $esc = [Regex]::Escape($root); $procs = Get-CimInstance Win32_Process | Where-Object { ($_.Name -in @('powershell.exe','node.exe')) -and $_.CommandLine -match $esc }; foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }"
echo Skydive Desktop Agent stopped.
timeout /t 1 >nul
