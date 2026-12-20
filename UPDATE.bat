@echo off
setlocal EnableExtensions
title Gohar Dispatch Copilot - UPDATE
cd /d "%~dp0"

echo ============================================
echo  Gohar Dispatch Copilot - one-click update
echo ============================================
echo.

where git >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Git nahi mila. Pehle Git for Windows install karo: https://git-scm.com/download/win
  pause
  exit /b 1
)
where npm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js / npm nahi mila. Pehle Node.js LTS install karo: https://nodejs.org
  pause
  exit /b 1
)

rem Remember the OLD server PID so the final health check can prove a
rem NEW process answered (not the old one still holding the port).
set "OLD_PID=0"
for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "try { $r=Invoke-RestMethod -Uri 'http://127.0.0.1:3001/api/health' -TimeoutSec 2; if($r.ok){[int]$r.pid} else {0} } catch {0}"`) do set "OLD_PID=%%P"
echo Purana server PID: %OLD_PID% ^(0 = band tha^)

echo [1/6] Purana copilot band kar raha hun ^(port 3001 PID se^)...
rem Kill ONLY the process LISTENING on port 3001 (by PID), then WAIT
rem until the port is free. Building over a still-running old server
rem is how stale dist / locked files / false health warnings happen.
powershell -NoProfile -Command "$conns=@(Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue); if($conns.Count -gt 0){ $pids=@($conns | Select-Object -ExpandProperty OwningProcess -Unique); foreach($procId in $pids){ $p=Get-Process -Id $procId -ErrorAction SilentlyContinue; if(-not $p){continue}; if($p.ProcessName -ne 'node'){Write-Host ('[ERROR] Port 3001 par node nahi, ' + $p.ProcessName + ' (PID ' + $procId + ') hai. Use khud band karo, phir UPDATE dobara chalao.'); exit 2}; Write-Host ('Band kar raha hun: node PID ' + $procId); Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue } }; for($i=0;$i -lt 30;$i++){ if(-not (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue)){Write-Host 'Port 3001 free hai.'; exit 0}; Start-Sleep -Milliseconds 500 }; Write-Host '[ERROR] Port 3001 free nahi hua - update rok diya, purana code hi chal raha hoga. Judge ko batao.'; exit 1"
if errorlevel 1 (
  pause
  exit /b 1
)

rem Backup current HEAD + data before touching anything (rollback path).
set "BACKUP_HEAD="
for /f "usebackq delims=" %%H in (`git rev-parse HEAD 2^>nul`) do set "BACKUP_HEAD=%%H"
if defined BACKUP_HEAD echo %BACKUP_HEAD% > ".update-backup-head.txt"
if exist "data" (
  if not exist ".update-backup\data" mkdir ".update-backup\data"
  robocopy "data" ".update-backup\data" /E /NFL /NDL /NJH /NJS /NP >nul
  if errorlevel 8 (
    echo [WARNING] Data backup copy me masla aaya. Asli data folder ko kuch nahi hua, update jaari hai.
  ) else (
    echo Backup ban gaya: .update-backup\data ^(purana HEAD %BACKUP_HEAD%^)
  )
)

echo [2/6] GitHub se naya code la raha hun ^(git fetch + reset^)...
git fetch origin
if errorlevel 1 goto :fetch_failed
git reset --hard origin/main
if errorlevel 1 goto :reset_failed

echo [3/6] Data folder check kar raha hun ^(purana data kabhi overwrite nahi hota^)...
if not exist "data" mkdir "data"
for %%F in (data-defaults\*.json) do (
  if not exist "data\%%~nxF" copy /y "%%F" "data\%%~nxF" >nul
)
rem .txt defaults too (e.g. carrier-agreement.txt) - json-only copy left
rem a fresh install without the agreement file the server serves.
for %%F in (data-defaults\*.txt) do (
  if not exist "data\%%~nxF" copy /y "%%F" "data\%%~nxF" >nul
)
if not exist ".env" (
  echo.
  echo [WARNING] .env file nahi mili. .env.example ko copy karke .env banao aur apni keys daalo.
  echo Keys kabhi chat ya GitHub par mat bhejo.
)

echo [4/6] Packages install kar raha hun ^(package.json badla ho to bhi safe^)...
rem Always install (root + server + pwa): skipping when node_modules
rem exists missed new/changed dependencies after an update.
call npm install
if errorlevel 1 goto :fail
call npm --prefix server install
if errorlevel 1 goto :fail
call npm --prefix pwa install
if errorlevel 1 goto :fail

echo [5/6] Naya version build kar raha hun...
call npm run build
if errorlevel 1 goto :fail

echo [6/6] Copilot start kar raha hun...
rem Absolute server path + explicit working folder: works from any cwd.
start "Gohar Dispatch Copilot Server" /min /d "%~dp0" node "%~dp0server\dist\index.js"
rem Health on 127.0.0.1 (not localhost): the answering PID must be NEW
rem (not OLD_PID), must own port 3001, and uptime must be fresh.
rem Missing API keys are a WARNING (offline/type-in still works), not a
rem failed update - ok=true means the server process is up.
powershell -NoProfile -Command "$old=[int]$env:OLD_PID; $last=''; for($i=0;$i -lt 30;$i++){ try { $r=Invoke-RestMethod -Uri 'http://127.0.0.1:3001/api/health' -TimeoutSec 2; if($r.ok){ if([int]$r.pid -eq $old -and $old -ne 0){ $last=('purana PID ' + $old + ' abhi bhi jawab de raha hai') } elseif([int]$r.uptime_sec -gt 180){ $last=('uptime ' + $r.uptime_sec + 's hai - ye abhi start hua server nahi lagta') } else { $owners=@(Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); if($owners -contains [int]$r.pid){ Write-Host ('Health OK: http://127.0.0.1:3001 (naya PID ' + $r.pid + ', uptime ' + $r.uptime_sec + 's)'); if(-not $r.deepgram_configured){Write-Host '[WARNING] Deepgram key nahi hai - sirf Offline/Type-In chalega.'}; if(-not $r.groq_configured){Write-Host '[WARNING] Groq key nahi hai - template jawab chalenge.'}; exit 0 }; $last=('health PID ' + $r.pid + ' port owner nahi hai') } } } catch { $last=$_.Exception.Message }; Start-Sleep -Seconds 1 }; Write-Host ('[ERROR] Naya server health par nahi aaya (' + $last + '). Judge ko batao.'); exit 1"
if errorlevel 1 goto :fail
start "" http://127.0.0.1:3001
echo.
echo DONE. Copilot khul gaya hai. Browser me Ctrl+Shift+R dabao taake naya version aaye.
pause
exit /b 0

:fetch_failed
echo.
echo [ERROR] git fetch fail hua. Upar wala message Judge ko bhej do.
echo Tumhari .env aur data folder ko kuch nahi hua.
goto :restart_old

:reset_failed
echo.
echo [ERROR] git reset fail hua. Upar wala message Judge ko bhej do.
echo Tumhari .env aur data folder ko kuch nahi hua.
goto :restart_old

:no_backup
echo Backup HEAD nahi mila, rollback nahi ho sakta. Tumhari .env aur data folder safe hain, Judge ko batao.
pause
exit /b 1

:restart_old
rem Code was never changed (fetch/reset failed) but step 1 already
rem killed the server: start the OLD version again and prove health.
echo Purana version dobara start kar raha hun...
start "Gohar Dispatch Copilot Server" /min /d "%~dp0" node "%~dp0server\dist\index.js"
powershell -NoProfile -Command "for($i=0;$i -lt 20;$i++){ try { $r=Invoke-RestMethod -Uri 'http://127.0.0.1:3001/api/health' -TimeoutSec 2; if($r.ok){ Write-Host ('Purana copilot chal raha hai: http://127.0.0.1:3001 (PID ' + $r.pid + ')'); exit 0 } } catch {}; Start-Sleep -Seconds 1 }; Write-Host '[ERROR] Purana server bhi start nahi hua. Judge ko batao.'; exit 1"
pause
exit /b 1

:fail
echo.
echo [ERROR] Update fail hua. Purana version wapas la raha hun ^(rollback^)...
if not defined BACKUP_HEAD goto :no_backup
rem A half-started NEW server may hold port 3001 / lock files: kill the
rem node listener first, exactly like step 1, before resetting code.
powershell -NoProfile -Command "$conns=@(Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue); foreach($procId in @($conns | Select-Object -ExpandProperty OwningProcess -Unique)){ $p=Get-Process -Id $procId -ErrorAction SilentlyContinue; if($p -and $p.ProcessName -eq 'node'){ Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue } }; for($i=0;$i -lt 20;$i++){ if(-not (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue)){ exit 0 }; Start-Sleep -Milliseconds 500 }; exit 1"
git reset --hard %BACKUP_HEAD%
if errorlevel 1 goto :rollback_failed
rem node_modules may be half-updated for the NEW code: reinstall for the
rem old code too, then build. Every step is checked - "rollback ho gaya"
rem is printed only after the old server answers health.
call npm install
if errorlevel 1 goto :rollback_failed
call npm --prefix server install
if errorlevel 1 goto :rollback_failed
call npm --prefix pwa install
if errorlevel 1 goto :rollback_failed
call npm run build
if errorlevel 1 goto :rollback_failed
start "Gohar Dispatch Copilot Server" /min /d "%~dp0" node "%~dp0server\dist\index.js"
powershell -NoProfile -Command "for($i=0;$i -lt 20;$i++){ try { $r=Invoke-RestMethod -Uri 'http://127.0.0.1:3001/api/health' -TimeoutSec 2; if($r.ok){ Write-Host ('Rollback ho gaya: purana copilot chal raha hai http://127.0.0.1:3001 (PID ' + $r.pid + ')'); exit 0 } } catch {}; Start-Sleep -Seconds 1 }; exit 1"
if errorlevel 1 goto :rollback_failed
echo Data backup yahan hai: .update-backup\data ^(.env aur data overwrite nahi hue^)
pause
exit /b 1

:rollback_failed
echo [ERROR] Rollback bhi pura nahi hua. Ghabrana nahi: .env aur data folder safe hain,
echo data backup .update-backup\data me hai. Ye poori window ka screenshot Judge ko bhej do.
pause
exit /b 1
