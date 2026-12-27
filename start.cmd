@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Please install Node.js 24 LTS first: https://nodejs.org
  pause
  exit /b 1
)
if not exist node_modules (
  echo First run: installing tools...
  call npm ci
  if errorlevel 1 (
    echo Install failed. Please check your network and try again.
    pause
    exit /b 1
  )
)
call npm run dev -- --open
pause
