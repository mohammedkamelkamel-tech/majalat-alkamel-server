@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0\.."

set "BASE_DIR=%CD%"
set "TASK_NAME=AlkamelMagazineServer"

echo ====================================================================
echo   Alkamel Straha - Install Windows 10 Auto-Start Service Task
echo ====================================================================
echo.

net session >nul 2>&1
if not %errorlevel%==0 (
    echo [INFO] Requesting Administrator permissions...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b 0
)

set "RUNNER_CMD="
if exist "%BASE_DIR%\Alkamel-Straha.exe" (
    set "RUNNER_EXE=%BASE_DIR%\Alkamel-Straha.exe"
    set "RUNNER_ARGS=--headless"
) else if exist "%BASE_DIR%\dist\Alkamel-Straha.exe" (
    set "RUNNER_EXE=%BASE_DIR%\dist\Alkamel-Straha.exe"
    set "RUNNER_ARGS=--headless"
) else if exist "%BASE_DIR%\Alkamel-Magazine.exe" (
    set "RUNNER_EXE=%BASE_DIR%\Alkamel-Magazine.exe"
    set "RUNNER_ARGS=--headless"
) else if exist "%BASE_DIR%\dist\Alkamel-Magazine.exe" (
    set "RUNNER_EXE=%BASE_DIR%\dist\Alkamel-Magazine.exe"
    set "RUNNER_ARGS=--headless"
) else if exist "%BASE_DIR%\runtime\node.exe" (
    set "RUNNER_EXE=%BASE_DIR%\runtime\node.exe"
    set "RUNNER_ARGS=%BASE_DIR%\server.js"
) else (
    for /f "delims=" %%N in ('where node 2^>nul') do (
        if not defined RUNNER_EXE set "RUNNER_EXE=%%N"
    )
    if not defined RUNNER_EXE (
        echo [ERROR] Neither Alkamel-Straha.exe nor Node.js was found.
        pause
        exit /b 1
    )
    set "RUNNER_ARGS=%BASE_DIR%\server.js"
)

echo [INFO] Target executable : "%RUNNER_EXE%"
if defined RUNNER_ARGS echo [INFO] Arguments         : "%RUNNER_ARGS%"
echo [INFO] Working directory : "%BASE_DIR%"
echo [INFO] Scheduled task    : %TASK_NAME%
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$taskName = '%TASK_NAME%';" ^
  "$exe = '%RUNNER_EXE%';" ^
  "$args = '%RUNNER_ARGS%';" ^
  "$workDir = '%BASE_DIR%';" ^
  "if ([string]::IsNullOrWhiteSpace($args)) { $action = New-ScheduledTaskAction -Execute $exe -WorkingDirectory $workDir } elseif ($args -eq '--headless') { $action = New-ScheduledTaskAction -Execute $exe -Argument '--headless' -WorkingDirectory $workDir } else { $action = New-ScheduledTaskAction -Execute $exe -Argument ('\"' + $args + '\"') -WorkingDirectory $workDir };" ^
  "$trigger = New-ScheduledTaskTrigger -AtStartup;" ^
  "$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest;" ^
  "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew;" ^
  "Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Alkamel Straha Local LAN Server (10.10.10.10)' -Force | Out-Null;" ^
  "Start-ScheduledTask -TaskName $taskName;" ^
  "Write-Host '[OK] Auto-start task registered and started successfully.'"

if %errorlevel%==0 (
    echo.
    echo [DONE] Alkamel Magazine will now start automatically with Windows 10.
    echo        Use scripts\server-control.bat to stop, restart, or inspect status.
) else (
    echo [ERROR] Failed to register auto-start scheduled task.
)

echo.
pause
endlocal
