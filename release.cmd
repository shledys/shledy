@echo off
setlocal
cd /d "%~dp0" || exit /b 1
python -B scripts\publish.py %*
exit /b %errorlevel%