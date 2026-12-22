@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "PORT_NUM=3000"
set "HOST_IP=10.10.10.10"
where node >nul 2>&1
if not errorlevel 1 (
    for /f "delims=" %%p in ('node "%~dp0scripts\init-release-db.js" --print-port 2^>nul') do set "PORT_NUM=%%p"
    for /f "delims=" %%h in ('node "%~dp0scripts\init-release-db.js" --print-host 2^>nul') do set "HOST_IP=%%h"
)

echo ====================================================================
echo   تشغيل سيرفر استراحة الكامل — الشبكة المحلية (Offline LAN)
echo   الرابط الرئيسي : http://%HOST_IP%:%PORT_NUM%
echo   لوحة الإدارة   : http://%HOST_IP%:%PORT_NUM%/admin
echo   حالة السيرفر   : http://%HOST_IP%:%PORT_NUM%/status
echo ====================================================================
echo.

if exist "%~dp0Alkamel-Straha.exe" (
    if /i "%~1"=="--background" (
        "%~dp0Alkamel-Straha.exe" --headless
    ) else (
        start "" "%~dp0Alkamel-Straha.exe"
    )
) else if exist "%~dp0Alkamel-Magazine.exe" (
    if /i "%~1"=="--background" (
        "%~dp0Alkamel-Magazine.exe" --headless
    ) else (
        start "" "%~dp0Alkamel-Magazine.exe"
    )
) else if exist "%~dp0runtime\node.exe" (
    "%~dp0runtime\node.exe" "%~dp0server.js"
) else (
    where node >nul 2>&1
    if errorlevel 1 (
        echo [خطأ] Node.js غير مثبت على هذا الجهاز.
        pause
        exit /b 1
    )
    node "%~dp0server.js"
)

if /i not "%~1"=="--background" (
    echo.
    echo تم إيقاف السيرفر. اضغط أي مفتاح للإغلاق...
    pause >nul
)
endlocal
