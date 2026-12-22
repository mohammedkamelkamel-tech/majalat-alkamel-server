@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "NO_PAUSE=0"
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"

set "PORT_NUM=3000"
where node >nul 2>&1
if not errorlevel 1 (
    for /f "delims=" %%p in ('node "%~dp0scripts\init-release-db.js" --print-port 2^>nul') do set "PORT_NUM=%%p"
)

echo ====================================================================
echo   إعداد جدار حماية Windows 10 لاستراحة الكامل (الشبكة المحلية فقط)
echo   المنفذ المعتمد: TCP %PORT_NUM%
echo ====================================================================
echo.

net session >nul 2>&1
if not %errorlevel%==0 (
    echo [INFO] جاري طلب صلاحية المسؤول لفتح المنفذ %PORT_NUM% للشبكة المحلية فقط...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -ArgumentList '--no-pause' -Verb RunAs -Wait"
    if "%NO_PAUSE%"=="0" pause
    exit /b 0
)

REM إزالة القاعدة القديمة إن وجدت لتحديث المنفذ بقاعدة نظيفة ومقيّدة بالشبكة المحلية فقط
netsh advfirewall firewall delete rule name="Alkamel Magazine LAN" >nul 2>&1
netsh advfirewall firewall add rule name="Alkamel Magazine LAN" dir=in action=allow protocol=TCP localport=%PORT_NUM% remoteip=LocalSubnet profile=private,domain description="Allow Alkamel Magazine local LAN access only on configured TCP port"

if %errorlevel%==0 (
    echo [OK] تم فتح المنفذ TCP %PORT_NUM% للاتصال المحلي فقط (LocalSubnet / Private LAN).
) else (
    echo [خطأ] تعذر إضافة قاعدة جدار الحماية. تأكد من التشغيل كمسؤول (Run as Administrator).
)

if "%NO_PAUSE%"=="0" (
    echo.
    pause
)
endlocal
