@echo off
cd /d "%~dp0..\"
node --check pipeline.mjs
if %ERRORLEVEL% NEQ 0 (echo PIPELINE FAIL) else (echo PIPELINE OK)
node --check lib\runner.mjs
if %ERRORLEVEL% NEQ 0 (echo RUNNER FAIL) else (echo RUNNER OK)
node --check lib\state.mjs
if %ERRORLEVEL% NEQ 0 (echo STATE FAIL) else (echo STATE OK)
