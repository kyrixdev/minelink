@echo off
title MineLink (rehearsal, fake Discord pages)
rem Starts the real worker and browser, but every discord.com / discord.gg page is a
rem fake test page served locally. Nothing reaches Discord. Use it to try a real AI model
rem (your own API key) on the real browser path. Close this window to stop.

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
set MINELINK_FIXTURE=1
node server.js
echo.
echo MineLink stopped.
pause
