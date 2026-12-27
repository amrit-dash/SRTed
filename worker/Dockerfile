FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
# CPU-only torch keeps the image ~1.5GB smaller than the default CUDA build
RUN pip install --no-cache-dir torch==2.5.1 torchaudio==2.5.1 --index-url https://download.pytorch.org/whl/cpu \
 && pip install --no-cache-dir -r requirements.txt

# Bake the 1.2GB MMS aligner model into the image: no download on every job
ENV TORCH_HOME=/models
RUN python -c "from torchaudio.pipelines import MMS_FA as b; b.get_model()"

COPY pipeline.py main.py user_keys.py ./
ENV PYTHONUNBUFFERED=1
CMD ["python", "main.py"]
