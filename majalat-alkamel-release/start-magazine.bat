@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

set "SERVER_HOST=10.10.10.10"
set "CURRENT_PORT=3000"
set "SELECTED_PORT="

for /f "usebackq tokens=1,2 delims==" %%a in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$h='10.10.10.10'; $p=3000; foreach($cf in @('server.config.json','config\server.config.json')){ if(Test-Path $cf){ try{ $j=Get-Content $cf -Raw | ConvertFrom-Json; if($j.server.host){$h=$j.server.host}; if($j.server.port){$p=[int]$j.server.port}; break }catch{} } }; if(Test-Path '.env'){ foreach($l in Get-Content '.env'){ if($l -match '^\s*SERVER_HOST\s*=\s*(.+)$'){$h=$Matches[1].Trim().Trim('\"''')} if($l -match '^\s*PORT\s*=\s*(\d+)$'){$p=[int]$Matches[1]} } }; Write-Output ('HOST='+$h); Write-Output ('PORT='+$p)" 2^>nul`) do (
    if /i "%%a"=="HOST" set "SERVER_HOST=%%b"
    if /i "%%a"=="PORT" set "CURRENT_PORT=%%b"
)

if not "%~1"=="" (
    set "SELECTED_PORT=%~1"
    goto :VALIDATE_PORT
)

echo ====================================================================
echo   تشغيل استراحة الكامل — اختيار البورت (Port Selection)
echo ====================================================================
echo   [Enter] التشغيل على البورت المحفوظ (%CURRENT_PORT%)
echo   [1] 3000  (افتراضي)   [2] 8080   [3] 8090   [4] 9090
echo   [5] 80    (اختياري عند الطلب فقط)
echo   أو أدخل أي رقم بورت حر بين 1024 و 65535:
echo.
set "PORT_CHOICE="
set /p "PORT_CHOICE=اختر البورت [%CURRENT_PORT%]: "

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
    echo [خطأ] رقم البورت "%SELECTED_PORT%" غير صالح. المسموح: 1024..65535 أو 80 عند الطلب.
    if not "%~1"=="" exit /b 1
    echo.
    set "SELECTED_PORT="
    goto :PROMPT_AGAIN
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=%SELECTED_PORT%; try{ $l=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any,$p); $l.Start(); $l.Stop(); exit 0 } catch { exit 2 }" >nul 2>&1
if errorlevel 2 (
    echo [تنبيه] البورت %SELECTED_PORT% مشغول حالياً! اختر بورتاً آخر مثل 3000 أو 8080 أو 8090 أو 9090.
    if not "%~1"=="" exit /b 1
    echo.
    goto :PROMPT_AGAIN
)

goto :START_NOW

:PROMPT_AGAIN
set "PORT_CHOICE="
set /p "PORT_CHOICE=أدخل رقم بورت متاح (1024-65535 أو 80): "
if "%PORT_CHOICE%"=="" set "PORT_CHOICE=3000"
set "SELECTED_PORT=%PORT_CHOICE%"
goto :VALIDATE_PORT

:START_NOW
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p=%SELECTED_PORT%; foreach($cf in @('config\server.config.json','server.config.json')){ if(Test-Path $cf){ try{ $j=Get-Content $cf -Raw | ConvertFrom-Json; $j.server.port=$p; ($j | ConvertTo-Json -Depth 10) | Set-Content -Path $cf -Encoding UTF8 }catch{} } }; if(Test-Path '.env'){ $c=Get-Content '.env' -Raw; if($c -match '(?m)^\s*PORT\s*='){ $c=[regex]::Replace($c,'(?m)^\s*PORT\s*=.*$',('PORT='+$p)) } else { $c=$c.TrimEnd()+\"`r`nPORT=\"+$p+\"`r`n\" }; Set-Content -Path '.env' -Value $c -Encoding UTF8 }" >nul 2>&1

set "PORT=%SELECTED_PORT%"
set "PORT_SUFFIX=:%SELECTED_PORT%"
if "%SELECTED_PORT%"=="80" set "PORT_SUFFIX="

echo.
echo   الرابط الرئيسي : http://%SERVER_HOST%%PORT_SUFFIX%
echo   لوحة الإدارة   : http://%SERVER_HOST%%PORT_SUFFIX%/admin
echo   إدارة الأقسام  : http://%SERVER_HOST%%PORT_SUFFIX%/admin/sections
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
    start "" "%MANAGER_EXE%" --port %SELECTED_PORT%
    endlocal
    exit /b 0
) else if defined SERVER_EXE (
    "%SERVER_EXE%" --port %SELECTED_PORT%
    pause
) else if defined SERVER_JS (
    "%NODE_BIN%" "%SERVER_JS%" --port %SELECTED_PORT%
    pause
) else (
    echo [ERROR] لم يتم العثور على Alkamel-Straha.exe أو Alkamel-Server.exe أو Majalat-Alkamel-Server-Build10.exe أو server.js.
    pause
)
endlocal
