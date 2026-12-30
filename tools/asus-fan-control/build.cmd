@echo off
rem Builds AsusFanControl.exe (the window) and afc.exe (the same program for the command line) with the C# compiler
rem that ships with Windows (.NET Framework 4).
cd /d "%~dp0"
set CSC="%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /optimize /platform:x64 /r:System.Windows.Forms.dll /r:System.Drawing.dll
%CSC% /target:winexe /out:AsusFanControl.exe AsusFanControl.cs || exit /b 1
%CSC% /target:exe /out:afc.exe AsusFanControl.cs || exit /b 1
