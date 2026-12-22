@echo off
chcp 65001 >nul
setlocal EnableExtensions

cd /d "%~dp0"
set "NO_PAUSE=0"
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"
if /i "%~1"=="--silent" set "NO_PAUSE=1"

echo ============================================================
echo   استراحة الكامل - تفعيل التشغيل التلقائي مع Windows 10
echo ============================================================
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo [تنبيه] يرجى تشغيل هذا الملف كمسؤول ^(Run as Administrator^)
  echo ليتم تسجيل مهمة التشغيل التلقائي عند إقلاع النظام.
  if "%NO_PAUSE%"=="0" pause
  exit /b 1
)

if not exist "%~dp0runtime" mkdir "%~dp0runtime"

REM إنشاء مشغّل خلفي خفيف لبدء السيرفر بدون نافذة سوداء مزعجة عند الإقلاع
set "VBS_LAUNCHER=%~dp0runtime\autostart-server.vbs"
> "%VBS_LAUNCHER%" (
  echo Set WshShell = CreateObject^("WScript.Shell"^)
  echo WshShell.CurrentDirectory = "%~dp0"
  echo WshShell.Run "cmd.exe /c """"%~dp0start-server.bat"""" --background", 0, False
)

set "TASK_NAME=AlkamelMagazineServer"
schtasks /Delete /TN "%TASK_NAME%" /F >nul 2>&1

schtasks /Create /TN "%TASK_NAME%" /SC ONSTART /RU SYSTEM /RL HIGHEST /TR "wscript.exe \"%VBS_LAUNCHER%\"" /F
if errorlevel 1 (
  echo [تنبيه] تعذر التسجيل على مستوى النظام، جارٍ التسجيل عند تسجيل دخول المستخدم...
  schtasks /Create /TN "%TASK_NAME%" /SC ONLOGON /RL HIGHEST /TR "wscript.exe \"%VBS_LAUNCHER%\"" /F
  if errorlevel 1 (
    echo [خطأ] فشل إنشاء مهمة التشغيل التلقائي في Task Scheduler.
    if "%NO_PAUSE%"=="0" pause
    exit /b 1
  )
)

echo [تم] تم تفعيل التشغيل التلقائي لاستراحة الكامل بنجاح ^(Task: %TASK_NAME%^).
echo سيعمل السيرفر تلقائياً في الخلفية بعد كل إعادة تشغيل لنظام Windows 10.
echo لإلغاء التشغيل التلقائي في أي وقت، شغّل الملف: disable-autostart.bat
echo.
if "%NO_PAUSE%"=="0" pause
exit /b 0
