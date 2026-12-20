@echo off
cd /d "%~dp0"
if exist "Alkamel-Magazine.exe" (
    "Alkamel-Magazine.exe"
) else (
    node server.js
)
pause
