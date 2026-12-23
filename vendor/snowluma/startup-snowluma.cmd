@echo off
rem SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
rem Wait 30 seconds after logon for QQ to start, then launch SnowLuma.
ping -n 31 127.0.0.1 >nul
call "%~dp0start-system-node.cmd"
