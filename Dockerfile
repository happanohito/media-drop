FROM node:22-bookworm-slim

ARG YT_DLP_VERSION=2026.11.23

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg git python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]==${YT_DLP_VERSION}"

ENV PATH="/opt/yt-dlp/bin:${PATH}" \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app
COPY server.mjs access.mjs ./
COPY public/ ./public/
RUN install -d -m 700 -o node -g node /app/data

USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
