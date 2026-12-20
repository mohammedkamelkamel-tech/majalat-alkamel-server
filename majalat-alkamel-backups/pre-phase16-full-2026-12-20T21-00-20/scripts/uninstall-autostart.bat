@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0\.."

set "TASK_NAME=AlkamelMagazineServer"

echo ====================================================================
echo   Alkamel Magazine - Remove Windows 10 Auto-Start Task
echo ====================================================================
echo.

net session >nul 2>&1
if not %errorlevel%==0 (
    echo [INFO] Requesting Administrator permissions...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b 0
)

call "%~dp0server-control.bat" stop >nul 2>&1

schtasks /End /TN "%TASK_NAME%" >nul 2>&1
schtasks /Delete /TN "%TASK_NAME%" /F >nul 2>&1
if %errorlevel%==0 (
    echo [OK] Scheduled task "%TASK_NAME%" removed successfully.
) else (
    echo [INFO] Scheduled task "%TASK_NAME%" was not installed or already removed.
)

echo.
pause
endlocal
