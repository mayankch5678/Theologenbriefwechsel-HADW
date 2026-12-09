# ThBw letters chatbot: the Node server only. The data set is not part of the
# image; it is mounted at /data (DATA_DIR=/data/current, see compose.yaml and
# scripts/refresh-data.sh), logs go to /logs.
FROM node:24-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=5055 \
    DATA_DIR=/data/current \
    LOG_DIR=/logs

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY public ./public
COPY scripts ./scripts
# The retrieval eval and gold-set builders, for the test step of
# scripts/refresh-data.sh; the committed fixtures stay out (.dockerignore).
COPY test ./test

ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION

RUN mkdir -p /data /logs && chown node:node /data /logs
USER node
EXPOSE 5055

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 5055) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "server/server.js"]
