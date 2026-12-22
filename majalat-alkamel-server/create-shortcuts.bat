@echo off
chcp 65001 >nul
setlocal EnableExtensions

cd /d "%~dp0"
set "NO_PAUSE=0"
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"
if /i "%~1"=="--silent" set "NO_PAUSE=1"

set "PORT_NUM=3000"
set "HOST_IP=10.10.10.10"
where node >nul 2>&1
if not errorlevel 1 (
  for /f "delims=" %%p in ('node "%~dp0scripts\init-release-db.js" --print-port 2^>nul') do set "PORT_NUM=%%p"
  for /f "delims=" %%h in ('node "%~dp0scripts\init-release-db.js" --print-host 2^>nul') do set "HOST_IP=%%h"
)

echo ============================================================
echo   استراحة الكامل - إنشاء اختصارات سطح المكتب
echo ============================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$Wsh = New-Object -ComObject WScript.Shell;" ^
  "$Desktop = [Environment]::GetFolderPath('Desktop');" ^
  "$AppDir = '%~dp0'.TrimEnd('\');" ^
  "$IconIco = Join-Path $AppDir 'assets\straha.ico';" ^
  "if (-not (Test-Path $IconIco)) { $IconIco = Join-Path $AppDir 'public\assets\favicon.ico'; }" ^
  "$IconLoc = if (Test-Path $IconIco) { $IconIco } else { 'shell32.dll,137' };" ^
  "$ManagerExe = Join-Path $AppDir 'Alkamel-Straha.exe';" ^
  "if (-not (Test-Path $ManagerExe)) { $ManagerExe = Join-Path $AppDir 'Alkamel-Magazine.exe'; }" ^
  "$MainTarget = if (Test-Path $ManagerExe) { $ManagerExe } else { Join-Path $AppDir 'start-server.bat' };" ^
  "$s1 = $Wsh.CreateShortcut((Join-Path $Desktop 'استراحة الكامل.lnk'));" ^
  "$s1.TargetPath = $MainTarget;" ^
  "$s1.WorkingDirectory = $AppDir;" ^
  "$s1.Description = 'تشغيل مدير وسيرفر استراحة الكامل على الشبكة المحلية';" ^
  "$s1.IconLocation = $IconLoc;" ^
  "$s1.Save();" ^
  "$s2 = $Wsh.CreateShortcut((Join-Path $Desktop 'إيقاف استراحة الكامل.lnk'));" ^
  "$s2.TargetPath = (Join-Path $AppDir 'stop-server.bat');" ^
  "$s2.WorkingDirectory = $AppDir;" ^
  "$s2.Description = 'إيقاف سيرفر استراحة الكامل بشكل آمن';" ^
  "$s2.IconLocation = if (Test-Path $IconIco) { $IconIco } else { 'shell32.dll,131' };" ^
  "$s2.Save();" ^
  "$s3 = $Wsh.CreateShortcut((Join-Path $Desktop 'حالة سيرفر استراحة الكامل.lnk'));" ^
  "$s3.TargetPath = 'http://%HOST_IP%:%PORT_NUM%/status';" ^
  "$s3.Description = 'فتح صفحة حالة سيرفر استراحة الكامل';" ^
  "$s3.IconLocation = if (Test-Path $IconIco) { $IconIco } else { 'shell32.dll,14' };" ^
  "$s3.Save();" ^
  "Write-Host '[OK] تم إنشاء 3 اختصارات على سطح المكتب بأيقونة استراحة الكامل بنجاح.'"

if errorlevel 1 (
  echo [خطأ] تعذر إنشاء اختصارات سطح المكتب.
  if "%NO_PAUSE%"=="0" pause
  exit /b 1
)

echo.
echo الاختصارات المنشأة على سطح المكتب:
echo   1. استراحة الكامل
echo   2. إيقاف استراحة الكامل
echo   3. حالة سيرفر استراحة الكامل ^(http://%HOST_IP%:%PORT_NUM%/status^)
echo.
if "%NO_PAUSE%"=="0" pause
exit /b 0
