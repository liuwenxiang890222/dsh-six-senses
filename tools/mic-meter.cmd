@echo off
chcp 65001 >nul
title 麦克风电平表
set PY=%LOCALAPPDATA%\Programs\Python\Python311\python.exe
if not exist "%PY%" set PY=python
"%PY%" "%~dp0..\sidecar\mic_meter.py"
echo.
echo 窗口关掉就行。
pause
