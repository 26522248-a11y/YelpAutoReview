@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [LOI] Chua cai Node.js. Cai ban 22-24 tu https://nodejs.org roi mo lai cua so nay.
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -v') do set NODEVER=%%v
echo Node !NODEVER!

if not exist "package.json" (
  echo [LOI] Khong thay package.json. Chay file nay trong thu muc goc cua project.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Dang cai dependency...
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    echo [LOI] npm ci that bai. Kiem tra ket noi mang roi chay lai.
    pause
    exit /b 1
  )
)

if not exist "config.json" if exist "config.example.json" (
  copy /y "config.example.json" "config.json" >nul
  echo Da tao config.json tu config.example.json
)

echo Kiem tra moi truong...
node runner\run.js doctor
if errorlevel 2 (
  echo [LOI] Preflight that bai. Lam theo goi y tieng Viet o tren roi chay lai.
  pause
  exit /b 2
)

if "%~1"=="" (
  node runner\run.js run --resume
) else (
  node runner\run.js run --source "%~1" --resume
)

set RC=!ERRORLEVEL!
echo.
echo Ket thuc voi ma !RC!. Bao cao: runs\report.json ; loi dong: data\failed_items.jsonl
pause
exit /b !RC!
