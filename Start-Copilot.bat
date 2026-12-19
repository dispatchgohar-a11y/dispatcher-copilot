@echo off
title Gohar Dispatch Copilot Server
cd /d F:\dispatcher-copilot
echo Starting Gohar Dispatch Copilot on http://localhost:3001 ...
start "" http://localhost:3001
node server\dist\index.js
pause
