FROM docker.m.daocloud.io/library/node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates wget xvfb x11vnc novnc websockify fonts-noto-cjk fonts-liberation libasound2 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdbus-1-3 libdrm2 libgbm1 libgtk-3-0 libnspr4 libnss3 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 xdg-utils \
    && wget -q -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get install -y /tmp/chrome.deb \
    && rm -f /tmp/chrome.deb && rm -rf /var/lib/apt/lists/* \
    && useradd -m -s /bin/sh pwuser
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY electron ./electron
COPY config/selectors.json ./config/selectors.json
COPY server/server.js server/accounts.js server/account-browser.js server/browser-maintenance.js server/image-retention.js server/job-history.js server/queue-policy.js server/runtime-memory.js server/resource-governor.js server/settings.js ./server/
COPY server/public ./server/public
COPY server/seccomp_profile.json server/container-entrypoint.sh ./server/
RUN sed -i 's/\r$//' /app/server/container-entrypoint.sh && chmod -R a+rX /app
ENV DISPLAY=:99 IMAGE_DATA_DIR=/data IMAGE_WEB_CHROME_PATH=/usr/bin/google-chrome-stable HOME=/home/pwuser
ENTRYPOINT ["/bin/sh", "/app/server/container-entrypoint.sh"]
