@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

set "SERVER_HOST=10.10.10.10"
set "CURRENT_PORT=3000"
set "SELECTED_PORT="

REM Read saved host & port from .env or server.config.json (works without Node.js)
for /f "usebackq tokens=1,2 delims==" %%a in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$h='10.10.10.10'; $p=3000; foreach($cf in @('server.config.json','config\server.config.json')){ if(Test-Path $cf){ try{ $j=Get-Content $cf -Raw | ConvertFrom-Json; if($j.server.host){$h=$j.server.host}; if($j.server.port){$p=[int]$j.server.port}; break }catch{} } }; if(Test-Path '.env'){ foreach($l in Get-Content '.env'){ if($l -match '^\s*SERVER_HOST\s*=\s*(.+)$'){$h=$Matches[1].Trim().Trim('\"''')} if($l -match '^\s*PORT\s*=\s*(\d+)$'){$p=[int]$Matches[1]} } }; Write-Output ('HOST='+$h); Write-Output ('PORT='+$p)" 2^>nul`) do (
    if /i "%%a"=="HOST" set "SERVER_HOST=%%b"
    if /i "%%a"=="PORT" set "CURRENT_PORT=%%b"
)

echo ====================================================================
echo   استراحة الكامل — التشغيل السريع واختيار البورت وجدار الحماية
echo   Alkamel Straha — One-Click Port Selection, Firewall ^& Launcher
echo ====================================================================
echo.

if not "%~1"=="" (
    set "SELECTED_PORT=%~1"
    goto :VALIDATE_PORT
)

:SELECT_PORT
echo اختر بورت التشغيل (البورت المحفوظ حالياً: %CURRENT_PORT%):
echo   [Enter] الإبقاء على البورت الحالي (%CURRENT_PORT%)
echo   [1] 3000  (افتراضي موصى به)
echo   [2] 8080
echo   [3] 8090
echo   [4] 9090
echo   [5] 80    (اختياري عند الطلب فقط - يتطلب صلاحيات المسؤول)
echo   أو اكتب أي رقم بورت حر بين 1024 و 65535 مباشرة:
echo.
set "PORT_CHOICE="
set /p "PORT_CHOICE=رقم الخيار أو البورت [%CURRENT_PORT%]: "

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
    echo.
    if not "%~1"=="" exit /b 1
    goto :SELECT_PORT
)

REM Check TCP port availability before saving and launching
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=%SELECTED_PORT%; try{ $l=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any,$p); $l.Start(); $l.Stop(); exit 0 } catch { exit 2 }" >nul 2>&1
if errorlevel 2 (
    echo [تنبيه] البورت %SELECTED_PORT% مشغول حالياً ببرنامج آخر أو يتطلب صلاحيات المسؤول!
    if not "%~1"=="" exit /b 1
    echo اختر بورتاً آخر متاحاً مثل 3000 أو 8080 أو 8090 أو 9090.
    echo.
    goto :SELECT_PORT
)

REM Persist selected port to server.config.json (and .env if present)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=%SELECTED_PORT%; foreach($cf in @('config\server.config.json','server.config.json')){ if(Test-Path $cf){ try{ $j=Get-Content $cf -Raw | ConvertFrom-Json; $j.server.port=$p; ($j | ConvertTo-Json -Depth 10) | Set-Content -Path $cf -Encoding UTF8 }catch{} } }; if(Test-Path '.env'){ $c=Get-Content '.env' -Raw; if($c -match '(?m)^\s*PORT\s*='){ $c=[regex]::Replace($c,'(?m)^\s*PORT\s*=.*$',('PORT='+$p)) } else { $c=$c.TrimEnd()+\"`r`nPORT=\"+$p+\"`r`n\" }; Set-Content -Path '.env' -Value $c -Encoding UTF8 }" >nul 2>&1

set "PORT=%SELECTED_PORT%"
set "PORT_SUFFIX=:%SELECTED_PORT%"
if "%SELECTED_PORT%"=="80" set "PORT_SUFFIX="

echo.
echo [OK] تم اعتماد البورت TCP %SELECTED_PORT% والتحقق من توفره.
echo [INFO] جاري التحقق من قاعدة جدار حماية Windows للبورت TCP %SELECTED_PORT%...

set "FW_RULE=Alkamel Magazine"
net session >nul 2>&1
if not %errorlevel%==0 (
    echo [INFO] طلب صلاحية المسؤول لتحديث جدار الحماية للبورت TCP %SELECTED_PORT%...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c netsh advfirewall firewall delete rule name=\"Alkamel Magazine\" >nul 2>&1 & netsh advfirewall firewall add rule name=\"Alkamel Magazine\" dir=in action=allow protocol=TCP localport=%SELECTED_PORT%' -Verb RunAs -Wait"
) else (
    netsh advfirewall firewall delete rule name="%FW_RULE%" >nul 2>&1
    netsh advfirewall firewall add rule name="%FW_RULE%" dir=in action=allow protocol=TCP localport=%SELECTED_PORT% >nul 2>&1
)

netsh advfirewall firewall show rule name="%FW_RULE%" >nul 2>&1
if %errorlevel%==0 (
    echo [OK] تم تفعيل جدار الحماية على البورت TCP %SELECTED_PORT%.
) else (
    echo [WARN] لم يتم تحديث جدار الحماية تلقائياً. يمكنك تشغيل firewall-setup.bat كمسؤول للبورت %SELECTED_PORT%.
)

echo.
echo ====================================================================
echo   الروابط الفعلية للتشغيل على البورت %SELECTED_PORT%:
echo   واجهة الاستراحة : http://%SERVER_HOST%%PORT_SUFFIX%
echo   لوحة الإدارة    : http://%SERVER_HOST%%PORT_SUFFIX%/admin
echo   إدارة الأقسام   : http://%SERVER_HOST%%PORT_SUFFIX%/admin/sections
echo   حالة السيرفر    : http://%SERVER_HOST%%PORT_SUFFIX%/status
echo ====================================================================
echo.

set "MANAGER_EXE="
for %%M in ("%~dp0Alkamel-Straha.exe" "%~dp0dist\Alkamel-Straha.exe" "%~dp0Alkamel-Magazine.exe" "%~dp0dist\Alkamel-Magazine.exe" "%~dp0server\Alkamel-Straha.exe" "%~dp0resources\Alkamel-Straha.exe") do (
    if not defined MANAGER_EXE if exist "%%~fM" set "MANAGER_EXE=%%~fM"
)

set "SERVER_EXE="
for %%S in ("%~dp0Alkamel-Server.exe" "%~dp0Majalat-Alkamel-Server-Build10.exe" "%~dp0Majalat-Alkamel-Server-Build10\Majalat-Alkamel-Server-Build10.exe" "%~dp0server\Alkamel-Server.exe" "%~dp0dist\Alkamel-Server.exe" "%~dp0resources\Alkamel-Server.exe" "%~dp0..\Alkamel-Server.exe") do (
    if not defined SERVER_EXE if exist "%%~fS" set "SERVER_EXE=%%~fS"
)

set "SERVER_JS="
for %%J in ("%~dp0server.js" "%~dp0server\server.js" "%~dp0dist\server.js" "%~dp0resources\server.js" "%~dp0..\server.js") do (
    if not defined SERVER_JS if exist "%%~fJ" set "SERVER_JS=%%~fJ"
)

set "NODE_BIN=node"
for %%N in ("%~dp0runtime\node.exe" "%~dp0server\runtime\node.exe" "%~dp0resources\runtime\node.exe" "%~dp0..\runtime\node.exe") do (
    if exist "%%~fN" set "NODE_BIN=%%~fN"
)

if defined MANAGER_EXE (
    if not defined SERVER_EXE if not defined SERVER_JS (
        echo [WARN] لم يُعثر على Alkamel-Server.exe أو Majalat-Alkamel-Server-Build10.exe أو server.js بجانب المدير؛ يمكنك تحديده من زر التصفح داخل النافذة.
    )
    echo [START] فتح مدير استراحة الكامل ^(%MANAGER_EXE%^) على البورت %SELECTED_PORT% ...
    start "" "%MANAGER_EXE%" --port %SELECTED_PORT%
    timeout /t 2 /nobreak >nul
    endlocal
    exit /b 0
) else if defined SERVER_EXE (
    echo [START] تشغيل محرك السيرفر ^(%SERVER_EXE%^) على البورت %SELECTED_PORT% ...
    "%SERVER_EXE%" --port %SELECTED_PORT%
) else if defined SERVER_JS (
    echo [START] تشغيل %SERVER_JS% على البورت %SELECTED_PORT% ...
    "%NODE_BIN%" "%SERVER_JS%" --port %SELECTED_PORT%
) else (
    echo [ERROR] لم يتم العثور على Alkamel-Straha.exe أو Alkamel-Server.exe أو Majalat-Alkamel-Server-Build10.exe أو server.js.
)

echo.
pause
endlocal
