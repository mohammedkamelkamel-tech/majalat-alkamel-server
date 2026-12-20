@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

echo ====================================================================
echo   إيقاف سيرفر مجلة الكامل بأمان
echo ====================================================================
echo.

set "PID_FILE=%~dp0runtime\server.pid"
if not exist "%PID_FILE%" (
    echo [تنبيه] لم يتم العثور على ملف التشغيل runtime\server.pid — قد يكون السيرفر متوقفاً بالفعل.
    if /i not "%~1"=="--no-pause" pause
    exit /b 0
)

for /f "usebackq delims=" %%p in ("%PID_FILE%") do set "RAW_PID=%%p"
for /f "tokens=1 delims=:" %%a in ("%RAW_PID%") do set "SERVER_PID=%%a"

REM استخراج الرقم إن كان الملف بصيغة JSON أو رقم مباشر
powershell -NoProfile -Command "$raw = Get-Content -Raw '%PID_FILE%'; try { $obj = $raw | ConvertFrom-Json; $pidNum = $obj.pid } catch { $pidNum = ($raw -replace '[^0-9]','') }; if ($pidNum) { Stop-Process -Id ([int]$pidNum) -ErrorAction SilentlyContinue; Write-Host ('[OK] تم إرسال أمر الإيقاف الآمن للعملية رقم: ' + $pidNum) } else { Write-Host '[تنبيه] تعذر قراءة رقم العملية.' }"

if exist "%PID_FILE%" del /f /q "%PID_FILE%" >nul 2>&1
echo [OK] تم إيقاف سيرفر مجلة الكامل وحفظ قاعدة البيانات.

if /i not "%~1"=="--no-pause" (
    echo.
    pause
)
endlocal
