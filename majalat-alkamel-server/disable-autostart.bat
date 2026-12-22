@echo off
chcp 65001 >nul
setlocal EnableExtensions

echo ============================================================
echo   استراحة الكامل - إلغاء التشغيل التلقائي مع Windows
echo ============================================================
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo [تنبيه] يرجى تشغيل هذا الملف كمسؤول ^(Run as Administrator^).
  pause
  exit /b 1
)

set "TASK_NAME=AlkamelMagazineServer"
schtasks /Query /TN "%TASK_NAME%" >nul 2>&1
if errorlevel 1 (
  echo لا توجد مهمة تشغيل تلقائي مسجلة باسم %TASK_NAME%.
  echo.
  if /i not "%~1"=="--silent" pause
  exit /b 0
)

schtasks /Delete /TN "%TASK_NAME%" /F
if errorlevel 1 (
  echo [خطأ] تعذر حذف مهمة التشغيل التلقائي.
  if /i not "%~1"=="--silent" pause
  exit /b 1
)

echo [تم] تم إلغاء التشغيل التلقائي لاستراحة الكامل بنجاح.
echo.
if /i not "%~1"=="--silent" pause
exit /b 0
