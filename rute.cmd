@echo off
node "%~dp0rute.mjs" %*
if errorlevel 1 pause
