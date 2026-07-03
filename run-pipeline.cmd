@echo off
setlocal enabledelayedexpansion

:: Auto_Code — Standalone Pipeline Launcher
:: Usage: run-pipeline.cmd [task-file] [--project-root <path>] [options]
:: Example: run-pipeline.cmd tasks.md --project-root "C:\path\to\your-project" --dry-run

set "NODE=C:\Program Files\nodejs\node.exe"
set "PIPELINE_DIR=%~dp0"

:: Default task file if none provided
set "TASKFILE=%~1"
if "%TASKFILE%"=="" (
  echo Usage: run-pipeline.cmd ^<task-file^> --project-root ^<path^> [options]
  echo Example: run-pipeline.cmd tasks.md --project-root "C:\path\to\project" --dry-run
  exit /b 1
)

:: Resolve task file to absolute path
for %%F in ("%TASKFILE%") do set "TASKFILE=%%~fF"

:: Collect remaining args (skip first arg which is the task file)
set "ARGS="
shift
:argloop
if "%~1"=="" goto endargs
set "ARGS=!ARGS! %1"
shift
goto argloop
:endargs

echo.
echo Starting Auto_Code Pipeline...
echo Task file: %TASKFILE%
echo Options: %ARGS%
echo.

"%NODE%" "%PIPELINE_DIR%pipeline.mjs" "%TASKFILE%" %ARGS%

echo.
echo Pipeline exited with code %ERRORLEVEL%
