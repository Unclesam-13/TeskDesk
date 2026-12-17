@echo off
chcp 65001 >nul
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 server.py
) else (
  python server.py
)
if errorlevel 1 (
  echo.
  echo Could not start TaskDesk. Please install Python 3 from https://www.python.org/downloads/
  echo During install, tick "Add python.exe to PATH", then double-click this file again.
)
pause
