@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

echo ====================================================================
echo    تثبيت وإعداد استراحة الكامل — الإصدار النهائي لنظام Windows 10
echo    Alkamel Straha Final Release Installer (Offline LAN Edition)
echo ====================================================================
echo.

REM 1. التحقق من وجود بيئة التشغيل (Node.js أو النسخة التنفيذية المستقلة)
set "USE_EXE=0"
if exist "%~dp0Alkamel-Straha.exe" (
    set "USE_EXE=1"
    echo [OK] تم العثور على الملف التنفيذي الموحد Alkamel-Straha.exe
) else if exist "%~dp0Alkamel-Magazine.exe" (
    set "USE_EXE=1"
    echo [OK] تم العثور على الملف التنفيذي المستقل Alkamel-Magazine.exe
) else (
    where node >nul 2>&1
    if errorlevel 1 (
        echo [خطأ] لم يتم العثور على Node.js على هذا الجهاز.
        echo يرجى تثبيت Node.js 18 أو أحدث لمرة واحدة بدون الحاجة لإنترنت لاحقاً،
        echo ثم إعادة تشغيل هذا الملف install-windows.bat.
        pause
        exit /b 1
    )
    for /f "delims=" %%v in ('node -v') do echo [OK] تم العثور على Node.js الإصدار: %%v
)

echo.
echo --- الخطوة 1: إعداد عنوان الشبكة المحلية والمنفذ ومسار الأفلام ---
set "CFG_HOST=10.10.10.10"
set "CFG_PORT=3000"
set "CFG_MOVIES=H:\افلام"

set /p "INPUT_HOST=عنوان السيرفر على الشبكة المحلية [الافتراضي: %CFG_HOST%]: "
if not "%INPUT_HOST%"=="" set "CFG_HOST=%INPUT_HOST%"

set /p "INPUT_PORT=منفذ السيرفر القابل للتعديل [الافتراضي: %CFG_PORT%]: "
if not "%INPUT_PORT%"=="" set "CFG_PORT=%INPUT_PORT%"

set /p "INPUT_MOVIES=مسار مكتبة الأفلام الرئيسي [الافتراضي: %CFG_MOVIES%]: "
if not "%INPUT_MOVIES%"=="" set "CFG_MOVIES=%INPUT_MOVIES%"

echo.
echo --- الخطوة 2: تهيئة قاعدة البيانات والنسخة الاحتياطية الأولية وحساب المدير ---
node "%~dp0scripts\init-release-db.js" --init --interactive-admin --host "%CFG_HOST%" --port "%CFG_PORT%" --movies-root "%CFG_MOVIES%"
if errorlevel 1 (
    echo [خطأ] فشلت تهيئة قاعدة البيانات أو إنشاء حساب المدير.
    pause
    exit /b 1
)

echo.
echo --- الخطوة 3: إعداد جدار حماية Windows للسماح بالشبكة المحلية فقط ---
set /p "DO_FW=هل تريد فتح المنفذ %CFG_PORT% في جدار حماية Windows للشبكة المحلية فقط؟ (Y/N) [Y]: "
if /i "%DO_FW%"=="" set "DO_FW=Y"
if /i "%DO_FW%"=="Y" (
    call "%~dp0configure-firewall.bat" --no-pause
)

echo.
echo --- الخطوة 4: تفعيل التشغيل التلقائي عند تشغيل Windows ---
set /p "DO_AUTO=هل تريد تفعيل التشغيل التلقائي للسيرفر عند إقلاع Windows 10؟ (Y/N) [Y]: "
if /i "%DO_AUTO%"=="" set "DO_AUTO=Y"
if /i "%DO_AUTO%"=="Y" (
    call "%~dp0enable-autostart.bat" --no-pause
)

echo.
echo --- الخطوة 5: إنشاء اختصارات التشغيل والإيقاف والحالة على سطح المكتب ---
set /p "DO_SHORT=هل تريد إنشاء اختصارات (تشغيل / إيقاف / حالة السيرفر) على سطح المكتب؟ (Y/N) [Y]: "
if /i "%DO_SHORT%"=="" set "DO_SHORT=Y"
if /i "%DO_SHORT%"=="Y" (
    call "%~dp0create-shortcuts.bat" --no-pause
)

echo.
echo ====================================================================
echo   [نجاح] اكتمل تثبيت وإعداد استراحة الكامل بنجاح!
echo --------------------------------------------------------------------
echo   رابط الاستراحة   : http://%CFG_HOST%:%CFG_PORT%
echo   لوحة الإدارة     : http://%CFG_HOST%:%CFG_PORT%/admin
echo   حالة السيرفر     : http://%CFG_HOST%:%CFG_PORT%/status
echo   مسار الأفلام     : %CFG_MOVIES%
echo ====================================================================
echo.
set /p "START_NOW=هل تريد تشغيل سيرفر استراحة الكامل الآن؟ (Y/N) [Y]: "
if /i "%START_NOW%"=="" set "START_NOW=Y"
if /i "%START_NOW%"=="Y" (
    call "%~dp0start-server.bat"
)

endlocal
