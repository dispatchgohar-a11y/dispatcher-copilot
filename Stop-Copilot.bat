@echo off
setlocal EnableExtensions
title Gohar Dispatch Copilot - STOP
cd /d "%~dp0"

echo Stopping Gohar Dispatch Copilot ^(port 3001 wala process^)...
rem Kill ONLY the process LISTENING on port 3001 (by PID), never every
rem node.exe whose command line merely mentions dispatcher-copilot.
rem A non-node occupant is reported, not killed. Then WAIT until the
rem port is actually free before saying Done.
powershell -NoProfile -Command "$conns=@(Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue); if($conns.Count -eq 0){Write-Host 'Port 3001 par kuch nahi chal raha - copilot pehle se band hai.'; exit 0}; $pids=@($conns | Select-Object -ExpandProperty OwningProcess -Unique); foreach($procId in $pids){ $p=Get-Process -Id $procId -ErrorAction SilentlyContinue; if(-not $p){continue}; if($p.ProcessName -ne 'node'){Write-Host ('[ERROR] Port 3001 par node nahi, ' + $p.ProcessName + ' (PID ' + $procId + ') chal raha hai. Use khud band karo, main use nahi mar raha.'); exit 2}; Write-Host ('Band kar raha hun: node PID ' + $procId); Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }; for($i=0;$i -lt 30;$i++){ if(-not (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue)){Write-Host 'Done. Port 3001 free hai.'; exit 0}; Start-Sleep -Milliseconds 500 }; Write-Host '[ERROR] Port 3001 abhi bhi busy hai. Judge ko batao.'; exit 1"
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
