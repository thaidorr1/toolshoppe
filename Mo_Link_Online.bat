@echo off
cd /d "%~dp0"

echo [1/2] Dang khoi chay Server FastAPI (http://127.0.0.1:8000)...
start "Shopee Finder Server" /min cmd /k "call venv\Scripts\activate && uvicorn backend.main:app --host 0.0.0.0 --port 8000"

timeout /t 3 /nobreak >nul

echo [2/2] Dang tao link HTTPS cong khai...
cloudflared tunnel --url http://127.0.0.1:8000
if %errorlevel% neq 0 (
    echo.
    echo Cloudflare dang bi gioi han 429, tu dong chuyen sang kenh du phong Pinggy...
    ssh -p 443 -o StrictHostKeyChecking=no -R0:127.0.0.1:8000 a.pinggy.io
)
pause