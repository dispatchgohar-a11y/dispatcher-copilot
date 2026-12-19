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

echo [1/6] Purana copilot band kar raha hun...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'dispatcher-copilot' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 2 /nobreak >nul

echo [2/6] GitHub se naya code la raha hun ^(git fetch + reset^)...
git fetch origin
if errorlevel 1 (
  echo.
  echo [ERROR] git fetch fail hua. Upar wala message Judge ko bhej do.
  echo Tumhari .env aur data folder ko kuch nahi hua.
  pause
  exit /b 1
)
git reset --hard origin/main
if errorlevel 1 (
  echo.
  echo [ERROR] git reset fail hua. Upar wala message Judge ko bhej do.
  echo Tumhari .env aur data folder ko kuch nahi hua.
  pause
  exit /b 1
)

echo [3/6] Data folder check kar raha hun ^(purana data kabhi overwrite nahi hota^)...
if not exist "data" mkdir "data"
for %%F in (data-defaults\*.json) do (
  if not exist "data\%%~nxF" copy /y "%%F" "data\%%~nxF" >nul
)
if not exist ".env" (
  echo.
  echo [WARNING] .env file nahi mili. .env.example ko copy karke .env banao aur apni keys daalo.
  echo Keys kabhi chat ya GitHub par mat bhejo.
)

echo [4/6] Packages check kar raha hun...
if not exist "node_modules" call npm install
if errorlevel 1 goto :fail
if not exist "server\node_modules" call npm --prefix server install
if errorlevel 1 goto :fail
if not exist "pwa\node_modules" call npm --prefix pwa install
if errorlevel 1 goto :fail

echo [5/6] Naya version build kar raha hun...
call npm run build
if errorlevel 1 goto :fail

echo [6/6] Copilot start kar raha hun...
start "Gohar Dispatch Copilot Server" /min cmd /c "cd /d ""%~dp0"" && node server\dist\index.js"
powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 30;$i++){ try { $r=Invoke-RestMethod -Uri 'http://localhost:3001/api/health' -TimeoutSec 2; if($r.ok){$ok=$true; break} } catch {}; Start-Sleep -Seconds 1 }; if($ok){Write-Host 'Health OK: http://localhost:3001'} else {Write-Host '[WARNING] Server start hua lekin health jawab nahi aaya. Judge ko batao.'; exit 1}"
if errorlevel 1 (
  pause
  exit /b 1
)
start "" http://localhost:3001
echo.
echo DONE. Copilot khul gaya hai. Browser me Ctrl+Shift+R dabao taake naya version aaye.
pause
exit /b 0

:fail
echo.
echo [ERROR] Upar wala error Judge ko bhej do. Tumhari .env aur data folder safe hain.
pause
exit /b 1
