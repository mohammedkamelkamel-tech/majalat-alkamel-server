@echo off
chcp 65001 >nul
setlocal EnableExtensions

cd /d "%~dp0"
set "LABEL=%~1"
if "%LABEL%"=="" set "LABEL=manual"

echo ============================================================
echo   استراحة الكامل - إنشاء نسخة احتياطية فورية لقاعدة البيانات
echo ============================================================
echo.

set "NODE_BIN="
if exist "%~dp0runtime\node.exe" set "NODE_BIN=%~dp0runtime\node.exe"
if "%NODE_BIN%"=="" (
  where node >nul 2>&1
  if not errorlevel 1 set "NODE_BIN=node"
)
if "%NODE_BIN%"=="" (
  echo [خطأ] Node.js غير متوفر على الجهاز أو داخل مجلد runtime\. لا يمكن تشغيل أداة النسخ الاحتياطي.
  pause
  exit /b 1
)

"%NODE_BIN%" "%~dp0scripts\init-release-db.js" --backup-only --label "%LABEL%"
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
