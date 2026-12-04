@echo off
setlocal
set "PWSH=%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe"
if not exist "%PWSH%" set "PWSH=pwsh.exe"
"%PWSH%" -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0first-open-web.ps1" %*
