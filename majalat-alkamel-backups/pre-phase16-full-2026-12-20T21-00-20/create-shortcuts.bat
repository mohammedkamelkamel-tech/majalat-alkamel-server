@echo off
chcp 65001 >nul
setlocal EnableExtensions

cd /d "%~dp0"
set "NO_PAUSE=0"
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"
if /i "%~1"=="--silent" set "NO_PAUSE=1"

set "PORT_NUM=8080"
set "HOST_IP=10.10.10.10"
where node >nul 2>&1
if not errorlevel 1 (
  for /f "delims=" %%p in ('node "%~dp0scripts\init-release-db.js" --print-port 2^>nul') do set "PORT_NUM=%%p"
  for /f "delims=" %%h in ('node "%~dp0scripts\init-release-db.js" --print-host 2^>nul') do set "HOST_IP=%%h"
)

echo ============================================================
echo   مجلة الكامل - إنشاء اختصارات سطح المكتب
echo ============================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$Wsh = New-Object -ComObject WScript.Shell;" ^
  "$Desktop = [Environment]::GetFolderPath('Desktop');" ^
  "$AppDir = '%~dp0'.TrimEnd('\');" ^
  "$s1 = $Wsh.CreateShortcut((Join-Path $Desktop 'تشغيل مجلة الكامل.lnk'));" ^
  "$s1.TargetPath = (Join-Path $AppDir 'start-server.bat');" ^
  "$s1.WorkingDirectory = $AppDir;" ^
  "$s1.Description = 'تشغيل سيرفر مجلة الكامل على الشبكة المحلية';" ^
  "$s1.IconLocation = 'shell32.dll,137';" ^
  "$s1.Save();" ^
  "$s2 = $Wsh.CreateShortcut((Join-Path $Desktop 'إيقاف مجلة الكامل.lnk'));" ^
  "$s2.TargetPath = (Join-Path $AppDir 'stop-server.bat');" ^
  "$s2.WorkingDirectory = $AppDir;" ^
  "$s2.Description = 'إيقاف سيرفر مجلة الكامل بشكل آمن';" ^
  "$s2.IconLocation = 'shell32.dll,131';" ^
  "$s2.Save();" ^
  "$s3 = $Wsh.CreateShortcut((Join-Path $Desktop 'حالة سيرفر مجلة الكامل.lnk'));" ^
  "$s3.TargetPath = 'http://%HOST_IP%:%PORT_NUM%/status';" ^
  "$s3.Description = 'فتح صفحة حالة سيرفر مجلة الكامل';" ^
  "$s3.IconLocation = 'shell32.dll,14';" ^
  "$s3.Save();" ^
  "Write-Host '[OK] تم إنشاء 3 اختصارات على سطح المكتب بنجاح.'"

if errorlevel 1 (
  echo [خطأ] تعذر إنشاء اختصارات سطح المكتب.
  if "%NO_PAUSE%"=="0" pause
  exit /b 1
)

echo.
echo الاختصارات المنشأة على سطح المكتب:
echo   1. تشغيل مجلة الكامل
echo   2. إيقاف مجلة الكامل
echo   3. حالة سيرفر مجلة الكامل ^(http://%HOST_IP%:%PORT_NUM%/status^)
echo.
if "%NO_PAUSE%"=="0" pause
exit /b 0
