# Máy dựng Cutzy: Node 22 + FFmpeg + Chrome (HyperFrames) + font tiếng Việt. Không mở cổng nào.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg ca-certificates fontconfig fonts-noto-core fonts-noto-color-emoji \
      libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
      libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 libxshmfence1 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev && npx hyperframes browser ensure
# font Việt của bộ dựng cũng cài vào hệ thống (phụ đề FFmpeg / Chrome đều thấy)
COPY engine ./engine
RUN mkdir -p /usr/share/fonts/truetype/cutzy && cp engine/kit/fonts/*.woff2 /usr/share/fonts/truetype/cutzy/ && fc-cache -f >/dev/null
COPY runner.mjs ./
ENV NODE_ENV=production WORK_DIR=/app/work XUONG_CACHE=/app/work/cache
CMD ["node", "runner.mjs"]
