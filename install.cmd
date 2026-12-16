@echo off
setlocal
title PiBop Installer for pi

where pwsh >nul 2>&1
if %ERRORLEVEL% EQU 0 (
  set "PS_BIN=pwsh"
) else (
  set "PS_BIN=powershell"
)

"%PS_BIN%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "RC=%ERRORLEVEL%"

echo.
if "%~1"=="" pause
exit /b %RC%
