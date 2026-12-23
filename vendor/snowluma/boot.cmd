@echo off
rem SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
rem Launch the hidden SnowLuma supervisor via this copy's own directory.
start "" wscript.exe "%~dp0run-hidden.vbs"
exit /b 0
