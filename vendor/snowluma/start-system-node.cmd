@echo off
rem SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
setlocal
set "SNOW_DIR=%~dp0"

rem Duplicate-start guard. Override SNOWLUMA_HTTP_PORT before launch if needed.
if not defined SNOWLUMA_HTTP_PORT set "SNOWLUMA_HTTP_PORT=3010"
netstat -ano | findstr /c:":%SNOWLUMA_HTTP_PORT% " | findstr /c:"LISTENING" >nul && exit /b 0

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found in PATH. Install Node.js 24.22.1+ or use start-clean.cmd with the bundled runtime.
  exit /b 1
)

if not exist "%SNOW_DIR%.tmp" mkdir "%SNOW_DIR%.tmp"
set "TEMP=%SNOW_DIR%.tmp"
set "TMP=%SNOW_DIR%.tmp"

rem Never store the WebUI bootstrap password in this script. Provide it through
rem the environment, or copy config\bootstrap.local.example.cmd to
rem config\bootstrap.local.cmd and edit that ignored local-only file.
if not defined SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD if exist "%SNOW_DIR%config\bootstrap.local.cmd" call "%SNOW_DIR%config\bootstrap.local.cmd"

cd /d "%SNOW_DIR%"
node "%SNOW_DIR%check-node-version.cjs"
if errorlevel 1 exit /b 1
node "%SNOW_DIR%index.mjs" > "%SNOW_DIR%snowluma-run.log" 2> "%SNOW_DIR%snowluma-err.log"
set "EXIT_CODE=%ERRORLEVEL%"
endlocal & exit /b %EXIT_CODE%
