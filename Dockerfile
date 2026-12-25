FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1

# FFmpeg/ffprobe are system requirements (not pip packages).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY backend ./backend
COPY core ./core
COPY utils ./utils

# Render injects $PORT; default 8000 for local Docker runs.
CMD ["sh", "-c", "uvicorn backend.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
