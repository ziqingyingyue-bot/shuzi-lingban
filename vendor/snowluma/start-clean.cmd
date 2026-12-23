@echo off
rem SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
setlocal
set "SNOW_DIR=%~dp0"
if not exist "%SNOW_DIR%.tmp" mkdir "%SNOW_DIR%.tmp"
set "TEMP=%SNOW_DIR%.tmp"
set "TMP=%SNOW_DIR%.tmp"
cd /d "%SNOW_DIR%"
"%SNOW_DIR%node.exe" "%SNOW_DIR%index.mjs" > "%SNOW_DIR%snowluma-run.log" 2> "%SNOW_DIR%snowluma-err.log"
set "EXIT_CODE=%ERRORLEVEL%"
endlocal & exit /b %EXIT_CODE%
