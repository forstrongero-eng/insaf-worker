FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV CHROME_BIN=/usr/bin/chromium
ENV PORT=8120

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       chromium ca-certificates fonts-liberation fonts-noto-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY index.mjs glossary.json ./

RUN mkdir -p /data && chmod 777 /data

EXPOSE 8120

CMD ["node", "index.mjs"]
