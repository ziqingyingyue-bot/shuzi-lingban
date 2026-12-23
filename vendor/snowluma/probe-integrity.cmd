@echo off
rem SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
setlocal
set "OUT=%~dp0integrity-probe.txt"
whoami /groups > "%OUT%" 2>&1
echo --- >> "%OUT%"
whoami /user >> "%OUT%" 2>&1
endlocal
