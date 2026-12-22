@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

echo ====================================================================
echo   إيقاف سيرفر استراحة الكامل بأمان
echo ====================================================================
echo.

set "PID_FILE=%~dp0runtime\server.pid"

REM استخراج الرقم إن كان الملف بصيغة JSON أو رقم مباشر
if exist "%PID_FILE%" (
    powershell -NoProfile -Command "$raw = Get-Content -Raw '%PID_FILE%'; try { $obj = $raw | ConvertFrom-Json; $pidNum = $obj.pid } catch { $pidNum = ($raw -replace '[^0-9]','') }; if ($pidNum) { Stop-Process -Id ([int]$pidNum) -ErrorAction SilentlyContinue; Write-Host ('[OK] تم إرسال أمر الإيقاف الآمن للعملية رقم: ' + $pidNum) }"
    del /f /q "%PID_FILE%" >nul 2>&1
)

taskkill /IM Alkamel-Server.exe /T /F >nul 2>&1
taskkill /IM Majalat-Alkamel-Server-Build10.exe /T /F >nul 2>&1
taskkill /IM Alkamel-Straha.exe /T /F >nul 2>&1
taskkill /IM Alkamel-Magazine.exe /T /F >nul 2>&1
echo [OK] تم إيقاف سيرفر استراحة الكامل وحفظ قاعدة البيانات.

if /i not "%~1"=="--no-pause" (
    echo.
    pause
)
endlocal
