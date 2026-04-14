@echo off
title Gmail Subscription Manager

echo Starting Gmail Subscription Manager...
echo.

REM Start the Node server in background
start "Gmail Server" /min cmd /c "cd /d %~dp0 && node server.js"

REM Wait a moment for server to start
timeout /t 2 /nobreak >nul

echo Server started on http://localhost:3001
echo.
echo Starting Cloudflare Tunnel...
echo (Your public URL will appear below — copy it into Google Cloud Console)
echo.

REM Start cloudflare tunnel and show output
"%USERPROFILE%\cloudflared.exe" tunnel --url http://localhost:3001
