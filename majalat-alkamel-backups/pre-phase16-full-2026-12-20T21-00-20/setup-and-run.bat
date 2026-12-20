@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

echo ============================================================
echo   Alkamel Magazine - One-Click Firewall ^& Server Launcher
echo   Standalone Edition (magazine.db + uploads\posters)
echo ============================================================
echo.

netsh advfirewall firewall show rule name="Alkamel Magazine" >nul 2>&1
if %errorlevel%==0 (
    echo [OK] Windows Firewall rule "Alkamel Magazine" (TCP Port 8080) is ready.
    goto :LAUNCH_APP
)

net session >nul 2>&1
if not %errorlevel%==0 (
    echo [INFO] Requesting Administrator permission to open TCP Port 8080 in Windows Firewall...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath 'netsh.exe' -ArgumentList 'advfirewall firewall add rule name=\"Alkamel Magazine\" dir=in action=allow protocol=TCP localport=8080' -Verb RunAs -Wait"
    netsh advfirewall firewall show rule name="Alkamel Magazine" >nul 2>&1
    if %errorlevel%==0 (
        echo [OK] Port 8080 opened successfully in Windows Firewall.
    ) else (
        echo [WARN] Firewall rule was not added. You can run firewall-setup.bat as Administrator later.
    )
    goto :LAUNCH_APP
)

echo [INFO] Opening TCP Port 8080 in Windows Firewall...
netsh advfirewall firewall add rule name="Alkamel Magazine" dir=in action=allow protocol=TCP localport=8080
if %errorlevel%==0 (
    echo [OK] Port 8080 opened successfully in Windows Firewall.
) else (
    echo [WARN] Failed to add Windows Firewall rule.
)

:LAUNCH_APP
echo.
if exist "%~dp0Alkamel-Magazine.exe" (
    echo [START] Launching standalone Alkamel-Magazine.exe ...
    echo [DATA]  Database: %~dp0magazine.db
    echo [DATA]  Posters : %~dp0uploads\posters
    echo.
    "%~dp0Alkamel-Magazine.exe"
) else (
    echo [ERROR] Alkamel-Magazine.exe was not found next to this script.
    echo Download the Windows release Artifact from GitHub Actions or run "npm run build:exe".
)

echo.
pause
endlocal
