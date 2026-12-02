@echo off
title MineLink
rem One click: starts the worker (real browser for Discord), serves the console on
rem http://localhost:5173 and opens it already paired with the worker.
rem Close this window or the worker's browser window to stop everything.

cd /d "%~dp0worker"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get it from https://nodejs.org and run this again.
  pause
  exit /b 1
)

if not exist node_modules\playwright (
  echo First run: installing the worker's dependencies...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

set MINELINK_CONSOLE=1
node server.js
echo.
echo MineLink stopped.
pause
