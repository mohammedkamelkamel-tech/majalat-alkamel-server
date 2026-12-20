@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

echo ============================================================
echo   Alkamel Magazine - Windows Firewall Setup (TCP Port 8080)
echo ============================================================
echo.

net session >nul 2>&1
if not %errorlevel%==0 (
    echo [INFO] Requesting Administrator permission to configure Windows Firewall...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b 0
)

netsh advfirewall firewall show rule name="Alkamel Magazine" >nul 2>&1
if %errorlevel%==0 (
    echo [OK] Firewall rule "Alkamel Magazine" (TCP 8080) is already enabled.
) else (
    echo [INFO] Adding inbound rule for TCP Port 8080...
    netsh advfirewall firewall add rule name="Alkamel Magazine" dir=in action=allow protocol=TCP localport=8080
    if %errorlevel%==0 (
        echo [OK] Port 8080 opened successfully in Windows Firewall.
    ) else (
        echo [ERROR] Failed to add Windows Firewall rule.
    )
)

echo.
pause
endlocal
