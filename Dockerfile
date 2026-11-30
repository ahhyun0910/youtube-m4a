FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN python3 -m venv /opt/yt-m4a && /opt/yt-m4a/bin/python -m pip install --no-cache-dir -r requirements.txt
ENV YTMP4_PYTHON=/opt/yt-m4a/bin/python YTMP4_FFMPEG=/usr/bin/ffmpeg
COPY server.mjs ./
COPY index.html style.css app.js ./public/
USER node
CMD ["node", "server.mjs"]
