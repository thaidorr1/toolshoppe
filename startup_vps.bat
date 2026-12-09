@echo off
cd /d "%~dp0"

echo Dang khoi chay Shopee High-Commission Finder tai http://127.0.0.1:8000 ...
call venv\Scripts\activate
uvicorn backend.main:app --host 0.0.0.0 --port 8000
pause
