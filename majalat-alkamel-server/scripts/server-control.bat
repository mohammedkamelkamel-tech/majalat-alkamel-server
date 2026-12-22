@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0\.."

set "BASE_DIR=%CD%"
set "TASK_NAME=AlkamelMagazineServer"
set "PID_FILE=%BASE_DIR%\runtime\server.pid"

if not "%~1"=="" (
    if /i "%~1"=="start" goto :DO_START
    if /i "%~1"=="stop" goto :DO_STOP
    if /i "%~1"=="restart" goto :DO_RESTART
    if /i "%~1"=="status" goto :DO_STATUS
    if /i "%~1"=="logs" goto :DO_LOGS
    echo Usage: server-control.bat [start^|stop^|restart^|status^|logs]
    exit /b 1
)

:MENU
cls
echo ====================================================================
echo   Alkamel Straha (استراحة الكامل) - Local Server Control Panel
echo   Default Address: http://10.10.10.10:3000  ^|  Status: /status
echo ====================================================================
echo.
echo   [1] Start Server (تشغيل السيرفر)
echo   [2] Stop Server (إيقاف السيرفر)
echo   [3] Restart Server (إعادة تشغيل السيرفر)
echo   [4] Check Server Status (فحص حالة السيرفر)
echo   [5] Open Logs Folder (فتح مجلد السجلات Logs)
echo   [6] Enable Auto-Start on Windows Boot (تفعيل التشغيل التلقائي)
echo   [7] Disable Auto-Start (إلغاء التشغيل التلقائي)
echo   [0] Exit
echo.
set "CHOICE="
set /p "CHOICE=Select an option [0-7]: "

if "%CHOICE%"=="1" ( call :DO_START & pause & goto :MENU )
if "%CHOICE%"=="2" ( call :DO_STOP & pause & goto :MENU )
if "%CHOICE%"=="3" ( call :DO_RESTART & pause & goto :MENU )
if "%CHOICE%"=="4" ( call :DO_STATUS & pause & goto :MENU )
if "%CHOICE%"=="5" ( call :DO_LOGS & goto :MENU )
if "%CHOICE%"=="6" ( call "%~dp0install-autostart.bat" & goto :MENU )
if "%CHOICE%"=="7" ( call "%~dp0uninstall-autostart.bat" & goto :MENU )
if "%CHOICE%"=="0" exit /b 0
goto :MENU

:DO_START
echo [INFO] Starting Alkamel Magazine server...
schtasks /Query /TN "%TASK_NAME%" >nul 2>&1
if %errorlevel%==0 (
    schtasks /Run /TN "%TASK_NAME%" >nul 2>&1
    timeout /t 2 /nobreak >nul
    echo [OK] Started via Windows Scheduled Task "%TASK_NAME%".
    exit /b 0
)

if exist "%BASE_DIR%\Alkamel-Straha.exe" (
    start "Alkamel Straha Server" /D "%BASE_DIR%" /MIN "%BASE_DIR%\Alkamel-Straha.exe"
) else if exist "%BASE_DIR%\dist\Alkamel-Straha.exe" (
    start "Alkamel Straha Server" /D "%BASE_DIR%" /MIN "%BASE_DIR%\dist\Alkamel-Straha.exe"
) else if exist "%BASE_DIR%\Alkamel-Magazine.exe" (
    start "Alkamel Straha Server" /D "%BASE_DIR%" /MIN "%BASE_DIR%\Alkamel-Magazine.exe"
) else if exist "%BASE_DIR%\dist\Alkamel-Magazine.exe" (
    start "Alkamel Straha Server" /D "%BASE_DIR%" /MIN "%BASE_DIR%\dist\Alkamel-Magazine.exe"
) else if exist "%BASE_DIR%\runtime\node.exe" (
    start "Alkamel Straha Server" /D "%BASE_DIR%" /MIN "%BASE_DIR%\runtime\node.exe" "%BASE_DIR%\server.js"
) else (
    start "Alkamel Straha Server" /D "%BASE_DIR%" /MIN node "%BASE_DIR%\server.js"
)
timeout /t 2 /nobreak >nul
echo [OK] Start command issued. Check status at /status.
exit /b 0

:DO_STOP
echo [INFO] Stopping Alkamel Straha server...
schtasks /End /TN "%TASK_NAME%" >nul 2>&1
if exist "%PID_FILE%" (
    for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "try { (Get-Content '%PID_FILE%' -Raw | ConvertFrom-Json).pid } catch { '' }"`) do (
        if not "%%P"=="" (
            taskkill /PID %%P /T /F >nul 2>&1
            echo [OK] Stopped server process PID %%P.
        )
    )
    del /f /q "%PID_FILE%" >nul 2>&1
) else (
    taskkill /IM "Alkamel-Server.exe" /T /F >nul 2>&1
    taskkill /IM "Majalat-Alkamel-Server-Build10.exe" /T /F >nul 2>&1
    taskkill /IM "Alkamel-Straha.exe" /T /F >nul 2>&1
    taskkill /IM "Alkamel-Magazine.exe" /T /F >nul 2>&1
    echo [INFO] Stop command completed.
)
exit /b 0

:DO_RESTART
call :DO_STOP
timeout /t 1 /nobreak >nul
call :DO_START
exit /b 0

:DO_STATUS
powershell -NoProfile -Command ^
  "$cfgPath = if (Test-Path '%BASE_DIR%\server.config.json') { '%BASE_DIR%\server.config.json' } else { '%BASE_DIR%\config\server.config.json' };" ^
  "$port = 3000; try { $port = (Get-Content $cfgPath -Raw | ConvertFrom-Json).server.port } catch {};" ^
  "try { $res = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $port + '/api/status') -TimeoutSec 4; Write-Host '[ONLINE] Server is running:' $res.network.configuredUrl '| Active Connections:' $res.concurrency.activeConnections '| Uptime(s):' $res.system.uptimeSeconds } catch { Write-Host '[OFFLINE] Server is not responding on port' $port }"
exit /b 0

:DO_LOGS
if not exist "%BASE_DIR%\logs" mkdir "%BASE_DIR%\logs"
start "" explorer "%BASE_DIR%\logs"
exit /b 0
