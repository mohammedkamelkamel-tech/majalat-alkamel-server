@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

set "CURRENT_PORT=3000"
set "SELECTED_PORT="

for /f "usebackq delims=" %%p in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=3000; foreach($cf in @('server.config.json','config\server.config.json')){ if(Test-Path $cf){ try{ $j=Get-Content $cf -Raw | ConvertFrom-Json; if($j.server.port){$p=[int]$j.server.port}; break }catch{} } }; if(Test-Path '.env'){ foreach($l in Get-Content '.env'){ if($l -match '^\s*PORT\s*=\s*(\d+)$'){$p=[int]$Matches[1]} } }; Write-Output $p" 2^>nul`) do set "CURRENT_PORT=%%p"

set "ENGINE_EXE=%LOCALAPPDATA%\AlkamelStraha\runtime\engine\alkamel-engine.exe"
if not "%~2"=="" set "ENGINE_EXE=%~2"

set "MANAGER_EXE="
if exist "%~dp0Alkamel-Straha.exe" set "MANAGER_EXE=%~dp0Alkamel-Straha.exe"
if not defined MANAGER_EXE if exist "%~dp0dist\Alkamel-Straha.exe" set "MANAGER_EXE=%~dp0dist\Alkamel-Straha.exe"
if not "%~3"=="" set "MANAGER_EXE=%~3"

if not "%~1"=="" (
    set "SELECTED_PORT=%~1"
    goto :VALIDATE_PORT
)

echo ====================================================================
echo   استراحة الكامل — إعداد جدار حماية Windows الدائم للبرنامج والبورت
echo   Alkamel Straha — Permanent Windows Firewall Setup
echo ====================================================================
echo.
echo   [Enter] فتح البورت المحفوظ حالياً (%CURRENT_PORT%)
echo   [1] 3000  (افتراضي)   [2] 8080   [3] 8090   [4] 9090
echo   [5] 80    (اختياري عند الطلب فقط)
echo   أو أدخل أي رقم بورت بين 1024 و 65535:
echo.
set "PORT_CHOICE="
set /p "PORT_CHOICE=اختر البورت لفتحه في جدار الحماية [%CURRENT_PORT%]: "

if "%PORT_CHOICE%"=="" (
    set "SELECTED_PORT=%CURRENT_PORT%"
) else if "%PORT_CHOICE%"=="1" (
    set "SELECTED_PORT=3000"
) else if "%PORT_CHOICE%"=="2" (
    set "SELECTED_PORT=8080"
) else if "%PORT_CHOICE%"=="3" (
    set "SELECTED_PORT=8090"
) else if "%PORT_CHOICE%"=="4" (
    set "SELECTED_PORT=9090"
) else if "%PORT_CHOICE%"=="5" (
    set "SELECTED_PORT=80"
) else (
    set "SELECTED_PORT=%PORT_CHOICE%"
)

:VALIDATE_PORT
powershell -NoProfile -ExecutionPolicy Bypass -Command "$raw='%SELECTED_PORT%'; if($raw -notmatch '^\d{1,5}$'){ exit 1 }; $p=[int]$raw; if($p -eq 80 -or ($p -ge 1024 -and $p -le 65535)){ exit 0 } else { exit 1 }" >nul 2>&1
if errorlevel 1 (
    echo [خطأ] رقم البورت "%SELECTED_PORT%" غير صالح. أدخل رقماً بين 1024 و 65535 (أو 80 عند الطلب).
    pause
    exit /b 1
)

net session >nul 2>&1
if not %errorlevel%==0 (
    echo [INFO] جاري طلب صلاحية المسؤول لفتح البورت TCP %SELECTED_PORT% وإضافة استثناءات Alkamel-Straha.exe والمحرك المدمج...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Start-Process -FilePath '%~f0' -ArgumentList @('%SELECTED_PORT%','%ENGINE_EXE%','%MANAGER_EXE%') -Verb RunAs -Wait; exit 0 } catch { exit 1223 }"
    if errorlevel 1 (
        echo [تنبيه] تم إلغاء طلب صلاحية المسؤول ^(UAC^). لم يتم تعديل قواعد جدار الحماية.
        pause
        exit /b 1
    )
    exit /b 0
)

set "FW_ERR=0"

echo [INFO] تحديث قواعد جدار الحماية لاستراحة الكامل على البورت TCP %SELECTED_PORT%...
netsh advfirewall firewall delete rule name="Alkamel Magazine" >nul 2>&1
netsh advfirewall firewall add rule name="Alkamel Magazine" dir=in action=allow protocol=TCP localport=%SELECTED_PORT% enable=yes profile=any description="Allow Alkamel Straha TCP port %SELECTED_PORT%" >nul
if errorlevel 1 set "FW_ERR=1"

netsh advfirewall firewall delete rule name="Alkamel Straha Port" >nul 2>&1
netsh advfirewall firewall add rule name="Alkamel Straha Port" dir=in action=allow protocol=TCP localport=%SELECTED_PORT% enable=yes profile=any description="Allow Alkamel Straha Server TCP Port %SELECTED_PORT%" >nul
if errorlevel 1 set "FW_ERR=1"

if defined ENGINE_EXE (
    netsh advfirewall firewall delete rule name="Alkamel Straha Engine" >nul 2>&1
    netsh advfirewall firewall add rule name="Alkamel Straha Engine" dir=in action=allow program="%ENGINE_EXE%" enable=yes profile=any description="Allow Alkamel Straha Embedded Server Engine" >nul
    if errorlevel 1 set "FW_ERR=1"
)

if defined MANAGER_EXE (
    netsh advfirewall firewall delete rule name="Alkamel Straha Manager" >nul 2>&1
    netsh advfirewall firewall add rule name="Alkamel Straha Manager" dir=in action=allow program="%MANAGER_EXE%" enable=yes profile=any description="Allow Alkamel Straha Server Manager" >nul
    if errorlevel 1 set "FW_ERR=1"
)

if "%FW_ERR%"=="0" (
    echo [OK] تم تفعيل قواعد جدار الحماية الدائمة بنجاح:
    echo      - البورت: TCP %SELECTED_PORT%
    if defined ENGINE_EXE echo      - المحرك المدمج: %ENGINE_EXE%
    if defined MANAGER_EXE echo      - مدير السيرفر: %MANAGER_EXE%
) else (
    echo [ERROR] فشل إضافة إحدى قواعد جدار الحماية للبورت TCP %SELECTED_PORT%.
)

echo.
pause
endlocal
