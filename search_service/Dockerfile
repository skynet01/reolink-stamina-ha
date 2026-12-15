FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 HF_HUB_DISABLE_TELEMETRY=1 FASTEMBED_CACHE_PATH=/models
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 stamina && install -d -o stamina -g stamina /data /models
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY __init__.py clip.py search_service/
USER stamina
RUN python -c 'from search_service.clip import Clip; Clip()'
ENV HF_HUB_OFFLINE=1
COPY server.py vision.py search_service/
EXPOSE 8099
CMD ["python", "-m", "uvicorn", "search_service.server:create_app", "--factory", "--host", "0.0.0.0", "--port", "8099", "--limit-concurrency", "12", "--no-access-log"]
