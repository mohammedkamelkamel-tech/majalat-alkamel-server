@echo off
chcp 65001 >nul
setlocal EnableExtensions

cd /d "%~dp0"
set "LABEL=%~1"
if "%LABEL%"=="" set "LABEL=manual"

echo ============================================================
echo   مجلة الكامل - إنشاء نسخة احتياطية فورية لقاعدة البيانات
echo ============================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [خطأ] Node.js غير مثبت على الجهاز. لا يمكن تشغيل أداة النسخ الاحتياطي.
  pause
  exit /b 1
)

node "%~dp0scripts\init-release-db.js" --backup-only --label "%LABEL%"
if errorlevel 1 (
  echo.
  echo [خطأ] فشل إنشاء النسخة الاحتياطية.
  pause
  exit /b 1
)

echo.
echo [تم] تم حفظ النسخة الاحتياطية بنجاح داخل مجلد backups\.
if /i not "%~2"=="--silent" pause
exit /b 0
