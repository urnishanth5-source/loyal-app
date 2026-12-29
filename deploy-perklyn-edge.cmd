@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "FUNCTION_NAME=make-server-3a123995"
set "PROJECT_REF=alndspqybhpvejbsnqnk"
set "SOURCE=%~dp0supabase\functions\server"

if not exist "%SOURCE%\index.tsx" (
  echo Cannot find supabase\functions\server\index.tsx.
  echo Put this file in the root of your latest extracted Perklyn project and try again.
  goto failed
)
where npx.cmd >nul 2>&1
if errorlevel 1 (
  echo Install Node.js LTS, then reopen Command Prompt and try again.
  goto failed
)
if not defined TEMP goto failed

echo This will update the live Supabase Edge Function %FUNCTION_NAME%.
echo Project: %PROJECT_REF%
echo It will not apply database migrations or publish the website.
choice /C YN /N /M "Continue with the live function deploy? [Y/N] "
if errorlevel 2 exit /b 0
if not errorlevel 1 exit /b 0

set "STAGE=%TEMP%\perklyn-edge-%RANDOM%-%RANDOM%"
set "TARGET=%STAGE%\supabase\functions\%FUNCTION_NAME%"
if exist "%STAGE%" goto failed
mkdir "%TARGET%"
if errorlevel 1 goto failed
xcopy "%SOURCE%\*" "%TARGET%" /E /I /Y /Q
if errorlevel 1 goto failed
(
  echo project_id = "perklyn-edge"
  echo.
  echo [functions.%FUNCTION_NAME%]
  echo entrypoint = "./functions/%FUNCTION_NAME%/index.tsx"
  echo verify_jwt = true
) > "%STAGE%\supabase\config.toml"
if errorlevel 1 goto failed

call npx.cmd --yes supabase@latest login
if errorlevel 1 goto failed
call npx.cmd --yes supabase@latest functions deploy "%FUNCTION_NAME%" --remote=%PROJECT_REF% --use-api --workdir "%STAGE%"
if errorlevel 1 goto failed

echo.
echo Deploy finished. Check the timestamp for %FUNCTION_NAME% in Supabase Dashboard.
pause
exit /b 0

:failed
echo.
echo Deployment did not finish. Save the error shown above, but do not share tokens.
pause
exit /b 1
