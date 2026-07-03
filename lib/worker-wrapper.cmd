@echo off & chcp 65001 >nul
if not "%~8"=="" title %~8
cd /d "%~1"
set FORCE_COLOR=0
call %~2 < "%~3" >"%~4" 2>"%~5"
set EC=%ERRORLEVEL%
echo {"exitCode":%EC%,"completedAt":"%DATE% %TIME%"}>"%~6"
type nul >"%~7"
