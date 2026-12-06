@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

:: Auto-sync latest SGC Billing code from GitHub (safe offline fallback, keeps Windows & Linux identical)
where git >nul 2>&1
if %errorlevel%==0 (
  for /f "delims=" %%H in ('certutil -hashfile package.json SHA256 ^| findstr /v ":"') do set "OLD_HASH=%%H"
  git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=4 pull --ff-only origin main >nul 2>&1
  for /f "delims=" %%H in ('certutil -hashfile package.json SHA256 ^| findstr /v ":"') do set "NEW_HASH=%%H"
  if not "!OLD_HASH!"=="!NEW_HASH!" (
    call npm install --no-audit --no-fund >nul 2>&1
  )
)

start "" /b npx electron .
exit /b 0
