@echo off
setlocal
set "PIBOP_ROOT=%~dp0.."
if not defined VIBE_MODEL_HOST set "VIBE_MODEL_HOST=127.0.0.1"
if not defined VIBE_MODEL_PORT set "VIBE_MODEL_PORT=8787"

where node >nul 2>&1
if %ERRORLEVEL% EQU 0 (
  set "NODE_BIN=node"
) else if exist "%ProgramFiles%\nodejs\node.exe" (
  set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
) else (
  echo [pibop] Error: Node.js 18+ not found on PATH.
  exit /b 1
)

"%NODE_BIN%" "%PIBOP_ROOT%\src\pibop-openai-bridge.mjs" %*
