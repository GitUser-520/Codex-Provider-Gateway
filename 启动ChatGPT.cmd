@echo off
chcp 936 >nul
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0launch_chatgpt.ps1"
exit /b 0
