FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN NODE_OPTIONS=--tls-max-v1.2 npm install --omit=dev --ignore-scripts --no-audit --no-fund --fetch-timeout=30000 --fetch-retries=1 && npm cache clean --force
COPY src ./src
COPY scripts/import-firebase-users.mjs ./scripts/import-firebase-users.mjs
COPY scripts/seed-debug-accounts.mjs ./scripts/seed-debug-accounts.mjs
RUN chmod -R a+rX /app/src /app/scripts
# Каталог файлов чата живёт на томе. Docker создаёт пустой именованный том
# root:root, а процесс работает под node (uid 1000) — без этих прав загрузка
# падала с EACCES (жалоба №98, 07.12.2026). Владелец из образа наследуется
# новым томом; уже существующий том чинится один раз на сервере.
RUN mkdir -p /data/chat-files/.tmp && chown -R node:node /data
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
CMD ["node", "src/index.mjs"]
