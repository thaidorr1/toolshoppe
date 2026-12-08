@echo off
cd /d "%~dp0"

:: Chay Server FastAPI mo cong ra ben ngoai (0.0.0.0:8000) - Khong can mo Chrome
call venv\Scripts\activate
uvicorn backend.main:app --host 0.0.0.0 --port 8000
