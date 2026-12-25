@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"

set "NO_PAUSE=0"
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"

set "PORT_NUM=3000"
where node >nul 2>&1
if not errorlevel 1 (
    for /f "delims=" %%p in ('node "%~dp0scripts\init-release-db.js" --print-port 2^>nul') do set "PORT_NUM=%%p"
) else (
    for /f "usebackq delims=" %%p in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=3000; foreach($cf in @('server.config.json','config\server.config.json')){ if(Test-Path $cf){ try{ $j=Get-Content $cf -Raw | ConvertFrom-Json; if($j.server.port){$p=[int]$j.server.port}; break }catch{} } }; if(Test-Path '.env'){ foreach($l in Get-Content '.env'){ if($l -match '^\s*PORT\s*=\s*(\d+)$'){$p=[int]$Matches[1]} } }; Write-Output $p" 2^>nul`) do set "PORT_NUM=%%p"
)

set "ENGINE_EXE=%LOCALAPPDATA%\AlkamelStraha\runtime\engine\alkamel-engine.exe"
if not "%~2"=="" set "ENGINE_EXE=%~2"

set "MANAGER_EXE="
if exist "%~dp0Alkamel-Straha.exe" set "MANAGER_EXE=%~dp0Alkamel-Straha.exe"
if not defined MANAGER_EXE if exist "%~dp0dist\Alkamel-Straha.exe" set "MANAGER_EXE=%~dp0dist\Alkamel-Straha.exe"
if not "%~3"=="" set "MANAGER_EXE=%~3"

echo ====================================================================
echo   إعداد جدار حماية Windows 10/11 لاستراحة الكامل (قواعد دائمة)
echo   المنفذ المعتمد: TCP %PORT_NUM%
echo ====================================================================
echo.

net session >nul 2>&1
if not %errorlevel%==0 (
    echo [INFO] جاري طلب صلاحية المسؤول لإضافة استثناءات جدار الحماية لبرنامج استراحة الكامل والمحرك المدمج والمنفذ %PORT_NUM%...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Start-Process -FilePath '%~f0' -ArgumentList @('--no-pause','%ENGINE_EXE%','%MANAGER_EXE%') -Verb RunAs -Wait; exit 0 } catch { exit 1223 }"
    if errorlevel 1 (
        echo [تنبيه] تم إلغاء طلب صلاحية المسؤول ^(UAC^). لم يتم تعديل قواعد جدار الحماية.
        echo         يمكنك إعادة تشغيل هذا الملف لاحقاً كمسؤول ^(Run as Administrator^).
        if "%NO_PAUSE%"=="0" pause
        exit /b 1
    )
    if "%NO_PAUSE%"=="0" pause
    exit /b 0
)

set "FW_ERR=0"

REM 1. قاعدة المنفذ المعتمد للشبكة المحلية (مع إزالة القواعد القديمة لمنع التكرار)
netsh advfirewall firewall delete rule name="Alkamel Magazine LAN" >nul 2>&1
netsh advfirewall firewall add rule name="Alkamel Magazine LAN" dir=in action=allow protocol=TCP localport=%PORT_NUM% remoteip=LocalSubnet profile=private,domain description="Allow Alkamel Straha local LAN access on configured TCP port" >nul
if errorlevel 1 set "FW_ERR=1"

netsh advfirewall firewall delete rule name="Alkamel Straha Port" >nul 2>&1
netsh advfirewall firewall add rule name="Alkamel Straha Port" dir=in action=allow protocol=TCP localport=%PORT_NUM% enable=yes profile=any description="Allow Alkamel Straha Server TCP Port %PORT_NUM%" >nul
if errorlevel 1 set "FW_ERR=1"

REM 2. قاعدة دائمة لمحرك السيرفر المدمج في المسار الثابت (يمنع تكرار تحذيرات الجدار الناري بعد إعادة التشغيل أو التحديث)
if defined ENGINE_EXE (
    netsh advfirewall firewall delete rule name="Alkamel Straha Engine" >nul 2>&1
    netsh advfirewall firewall add rule name="Alkamel Straha Engine" dir=in action=allow program="%ENGINE_EXE%" enable=yes profile=any description="Allow Alkamel Straha Embedded Server Engine" >nul
    if errorlevel 1 set "FW_ERR=1"
)

REM 3. قاعدة دائمة للبرنامج الرئيسي Alkamel-Straha.exe إن وجد
if defined MANAGER_EXE (
    netsh advfirewall firewall delete rule name="Alkamel Straha Manager" >nul 2>&1
    netsh advfirewall firewall add rule name="Alkamel Straha Manager" dir=in action=allow program="%MANAGER_EXE%" enable=yes profile=any description="Allow Alkamel Straha Server Manager" >nul
    if errorlevel 1 set "FW_ERR=1"
)

if "%FW_ERR%"=="0" (
    echo [OK] تم إعداد قواعد جدار الحماية الدائمة بنجاح:
    echo      - المنفذ: TCP %PORT_NUM%
    if defined ENGINE_EXE echo      - المحرك المدمج: %ENGINE_EXE%
    if defined MANAGER_EXE echo      - مدير السيرفر: %MANAGER_EXE%
) else (
    echo [خطأ] تعذر إضافة إحدى قواعد جدار الحماية. تأكد من التشغيل كمسؤول ^(Run as Administrator^).
)

if "%NO_PAUSE%"=="0" (
    echo.
    pause
)
endlocal
