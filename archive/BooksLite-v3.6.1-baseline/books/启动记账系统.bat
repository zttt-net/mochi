@echo off
chcp 65001 >nul
cd /d "%~dp0"

REM 优先使用项目自带虚拟环境（含 cryptography，TOTP 密钥加密）
set "PY=%~dp0..\.venv\Scripts\python.exe"
if not exist "%PY%" set "PY="

if not defined PY (
  where python >nul 2>nul
  if not errorlevel 1 set "PY=python"
)
if not defined PY (
  where py >nul 2>nul
  if not errorlevel 1 set "PY=py -3"
)
if not defined PY (
  echo [错误] 未找到 Python。请先运行项目根目录的 setup.ps1 一键安装环境，
  echo        或安装 Python 3.9+ 并勾选 "Add to PATH"。
  pause
  exit /b 1
)

echo ============================================
echo   BooksLite 内部记账系统
echo   启动后浏览器会自动打开 http://127.0.0.1:8080
echo   关闭本窗口即停止服务
echo ============================================
echo.

start "" /min cmd /c "timeout /t 2 >nul & start "" http://127.0.0.1:8080"
"%PY%" server.py --port 8080
pause
