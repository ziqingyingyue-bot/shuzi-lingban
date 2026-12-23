' SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
' Launch SnowLuma from this copy's own directory without a console window.
Option Explicit
Dim shell, fso, baseDir, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
command = "cmd.exe /c """ & baseDir & "\start-system-node.cmd"""
shell.Run command, 0, False
