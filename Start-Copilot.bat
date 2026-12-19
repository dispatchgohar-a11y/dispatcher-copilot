@echo off
setlocal EnableExtensions
title Gohar Dispatch Copilot - START
rem Relative to THIS bat file, wherever the folder lives (no fixed F:\ path).
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js nahi mila. Pehle Node.js LTS install karo: https://nodejs.org
  pause
  exit /b 1
)
where npm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] npm nahi mila. Pehle Node.js LTS install karo: https://nodejs.org
  pause
  exit /b 1
)

rem Already running and healthy? Just open the browser, do not start a second copy.
powershell -NoProfile -Command "try { $r=Invoke-RestMethod -Uri 'http://127.0.0.1:3001/api/health' -TimeoutSec 2; if($r.ok){Write-Host ('Copilot pehle se chal raha hai (PID ' + $r.pid + ', uptime ' + $r.uptime_sec + 's).'); if(-not $r.deepgram_configured){Write-Host '[WARNING] Deepgram key nahi hai - sirf Offline/Type-In chalega.'}; if(-not $r.groq_configured){Write-Host '[WARNING] Groq key nahi hai - template jawab chalenge.'}; exit 0} } catch {}; exit 1"
if not errorlevel 1 (
  start "" http://127.0.0.1:3001
  exit /b 0
)

rem Port busy but health jawab nahi de raha = purana/mara hua server.
rem Kill by port-3001 PID (node only) and WAIT for the port to free up.
powershell -NoProfile -Command "$conns=@(Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue); if($conns.Count -gt 0){ $pids=@($conns | Select-Object -ExpandProperty OwningProcess -Unique); foreach($procId in $pids){ $p=Get-Process -Id $procId -ErrorAction SilentlyContinue; if(-not $p){continue}; if($p.ProcessName -ne 'node'){Write-Host ('[ERROR] Port 3001 par node nahi, ' + $p.ProcessName + ' (PID ' + $procId + ') hai. Use khud band karo.'); exit 2}; Write-Host ('Purana server band kar raha hun: node PID ' + $procId); Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue } }; for($i=0;$i -lt 30;$i++){ if(-not (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue)){exit 0}; Start-Sleep -Milliseconds 500 }; Write-Host '[ERROR] Port 3001 free nahi hua. Judge ko batao.'; exit 1"
if errorlevel 1 (
  pause
  exit /b 1
)

if not exist "%~dp0server\dist\index.js" (
  echo Pehli dafa build kar raha hun...
  call npm install
  if errorlevel 1 goto :fail
  call npm --prefix server install
  if errorlevel 1 goto :fail
  call npm --prefix pwa install
  if errorlevel 1 goto :fail
  call npm run build
  if errorlevel 1 goto :fail
)

echo Starting Gohar Dispatch Copilot on http://127.0.0.1:3001 ...
rem Absolute server path + explicit working folder: works from any cwd.
start "Gohar Dispatch Copilot Server" /min /d "%~dp0" node "%~dp0server\dist\index.js"

rem Health wait on 127.0.0.1 (not localhost): verify the answering PID is
rem the port-3001 owner, print pid/uptime, warn on missing API keys.
powershell -NoProfile -Command "$last=''; for($i=0;$i -lt 30;$i++){ try { $r=Invoke-RestMethod -Uri 'http://127.0.0.1:3001/api/health' -TimeoutSec 2; if($r.ok){ $owners=@(Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); if($owners -contains [int]$r.pid){ Write-Host ('Health OK: http://127.0.0.1:3001 (PID ' + $r.pid + ', uptime ' + $r.uptime_sec + 's)'); if(-not $r.deepgram_configured){Write-Host '[WARNING] Deepgram key nahi hai - sirf Offline/Type-In chalega.'}; if(-not $r.groq_configured){Write-Host '[WARNING] Groq key nahi hai - template jawab chalenge.'}; exit 0 }; $last=('health PID ' + $r.pid + ' port owner nahi hai') } } catch { $last=$_.Exception.Message }; Start-Sleep -Seconds 1 }; Write-Host ('[WARNING] Server start hua lekin health jawab nahi aaya (' + $last + '). Judge ko batao.'); exit 1"
if errorlevel 1 (
  pause
  exit /b 1
)
start "" http://127.0.0.1:3001
echo DONE. Copilot khul gaya hai.
exit /b 0

:fail
echo [ERROR] Upar wala error Judge ko bhej do. Tumhari .env aur data folder safe hain.
pause
exit /b 1
