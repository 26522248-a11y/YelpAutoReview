@echo off
setlocal EnableExtensions
cd /d "%~dp0"

echo ============================================
echo  Yelp unified pipeline - 1-click launcher
echo ============================================

where node >nul 2>&1
if errorlevel 1 (
  echo [X] Khong tim thay Node.js. Cai Node 22 LTS hoac 24 tai https://nodejs.org
  pause
  exit /b 1
)
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODEMAJOR=%%v
if %NODEMAJOR% LSS 22 (
  echo [X] Node hien tai qua cu (%NODEMAJOR%). Can Node 22 tro len.
  pause
  exit /b 1
)

if not exist "autoreview\node_modules\yaml" (
  echo [*] Cai dependency (yaml, dotenv)...
  pushd autoreview
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    echo [!] npm ci that bai, thu npm install...
    call npm install --no-audit --no-fund
  )
  popd
)

if not exist "autoreview\config.yaml" (
  if exist "autoreview\config.example.yaml" (
    copy /Y "autoreview\config.example.yaml" "autoreview\config.yaml" >nul
    echo [*] Da tao autoreview\config.yaml tu file mau.
  )
)
if not exist "autoreview\.env" (
  if exist "autoreview\.env.example" (
    copy /Y "autoreview\.env.example" "autoreview\.env" >nul
    echo [*] Da tao autoreview\.env tu file mau.
  )
)

if /I "%1"=="doctor" goto :cmd
if /I "%1"=="login" goto :cmd
if /I "%1"=="post" goto :cmd
if /I "%1"=="verify" goto :cmd
if /I "%1"=="report" goto :cmd
if /I "%1"=="bench" goto :cmd
if /I "%1"=="proxies" goto :cmd
if /I "%1"=="dlq" goto :cmd
if /I "%1"=="import" goto :cmd
if /I "%1"=="resolve" goto :cmd
if /I "%1"=="cycle" goto :cmd

echo [*] Pre-flight...
node pipeline\cli.js doctor
if errorlevel 1 (
  echo [X] Pre-flight that bai. Sua theo huong dan trong log roi chay lai.
  pause
  exit /b 2
)
echo [*] Chay cycle...
node pipeline\cli.js cycle %*
set RC=%ERRORLEVEL%
echo.
echo [*] Xong. Log: data\logs  (bao cao: node pipeline\cli.js report)
pause
exit /b %RC%

:cmd
node pipeline\cli.js %*
exit /b %ERRORLEVEL%
