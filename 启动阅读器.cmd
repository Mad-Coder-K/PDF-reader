@echo off
setlocal
cd /d "%~dp0"
title PDF Reader - Online Dictionary Helper

set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"

"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1" -Port 8765

echo.
echo  Server stopped.
pause
