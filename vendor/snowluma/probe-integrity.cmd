@echo off
setlocal
set "OUT=%~dp0integrity-probe.txt"
whoami /groups > "%OUT%" 2>&1
echo --- >> "%OUT%"
whoami /user >> "%OUT%" 2>&1
endlocal
