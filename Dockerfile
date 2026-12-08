FROM node:26-alpine

ENV NODE_ENV=production
WORKDIR /app

RUN apk add --no-cache ca-certificates tzdata \
    && install -d -m 700 -o node -g node /app/data \
    && install -m 600 -o node -g node /dev/null /app/data/.keep

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src/ ./src/

USER node
CMD ["node", "src/index.js"]
