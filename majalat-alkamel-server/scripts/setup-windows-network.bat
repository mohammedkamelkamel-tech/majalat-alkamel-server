@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0\.."

echo ====================================================================
echo   Alkamel Magazine - Windows 10 Static IP & Firewall Setup
echo   Default Server Address: 10.10.10.10 | Default Port: 8080
echo ====================================================================
echo.

net session >nul 2>&1
if not %errorlevel%==0 (
    echo [INFO] Requesting Administrator permissions...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b 0
)

set "PORT=8080"
set /p "INPUT_PORT=Enter server TCP port [Default 8080]: "
if not "%INPUT_PORT%"=="" set "PORT=%INPUT_PORT%"

echo.
echo [1/2] Opening Windows Firewall TCP port %PORT% (Private/Domain LAN only)...
netsh advfirewall firewall delete rule name="Alkamel Magazine" >nul 2>&1
netsh advfirewall firewall add rule name="Alkamel Magazine" dir=in action=allow protocol=TCP localport=%PORT% profile=private,domain
if %errorlevel%==0 (
    echo [OK] Windows Firewall rule enabled for TCP port %PORT%.
) else (
    echo [WARN] Could not add Windows Firewall rule.
)

echo.
echo [2/2] Current network adapters on this Windows 10 server:
netsh interface ipv4 show interfaces
echo.
set "SET_IP=N"
set /p "SET_IP=Do you want to assign Static IP 10.10.10.10 to a LAN adapter now? (Y/N) [N]: "
if /i "%SET_IP%"=="Y" (
    set "IFACE=Ethernet"
    set /p "IFACE=Enter exact adapter name [Default: Ethernet]: "
    set "STATIC_IP=10.10.10.10"
    set /p "STATIC_IP=Enter Static IP [Default: 10.10.10.10]: "
    set "SUBNET=255.255.255.0"
    set /p "SUBNET=Enter Subnet Mask [Default: 255.255.255.0]: "
    set "GATEWAY=10.10.10.1"
    set /p "GATEWAY=Enter Gateway [Default: 10.10.10.1, or type NONE]: "

    if /i "%GATEWAY%"=="NONE" (
        netsh interface ipv4 set address name="%IFACE%" static %STATIC_IP% %SUBNET%
    ) else (
        netsh interface ipv4 set address name="%IFACE%" static %STATIC_IP% %SUBNET% %GATEWAY%
    )
    if %errorlevel%==0 (
        echo [OK] Static IP %STATIC_IP% assigned to "%IFACE%".
    ) else (
        echo [ERROR] Failed to assign Static IP. Check adapter name and try again.
    )
) else (
    echo [INFO] Skipped Static IP change. You can configure 10.10.10.10 later anytime.
)

echo.
echo Done! Subscribers can open: http://10.10.10.10:%PORT%
pause
endlocal
