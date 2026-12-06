# SGC Billing 24/7 Cloud & Mobile PWA Server (Render / Docker)
FROM node:22-slim

# Install Chromium & fonts for Puppeteer A4 GST Invoice PDF generation
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    fonts-liberation \
    fonts-noto-core \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    CLOUD_MODE=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY server.js cloud_db_sync.js drive_pdf_reconciler.js bill_html.js ai_challan_scanner.js ./
COPY public ./public
COPY assets ./assets

EXPOSE 3737
CMD ["node", "server.js"]
