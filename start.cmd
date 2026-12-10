@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title Orca Pulse Backend

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [Orca Pulse] Node.js was not found.
  echo   Install Node.js 22.5+ and make sure `node` is on PATH.
  echo.
  exit /b 1
)

node --no-warnings server.js

if errorlevel 1 (
  echo.
  echo   [Orca Pulse] backend exited with code %errorlevel%.
  echo.
)
