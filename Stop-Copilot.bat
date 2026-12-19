@echo off
echo Stopping Gohar Dispatch Copilot Node server...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'dispatcher-copilot' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
echo Done.
