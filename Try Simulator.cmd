@echo off
title MineLink (simulator)
rem Opens the MineLink console on its built-in simulator. Nothing reaches Discord,
rem no Discord login and no API key are needed. Close this window to stop.

cd /d "%~dp0worker"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get it from https://nodejs.org and run this again.
  pause
  exit /b 1
)

node console.js
echo.
echo MineLink stopped.
pause
