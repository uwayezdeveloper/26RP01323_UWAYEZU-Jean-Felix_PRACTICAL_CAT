FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM deps AS test
COPY package.json ./
COPY src ./src
COPY public ./public
COPY seed ./seed
COPY db ./db
COPY test ./test
CMD ["npm", "test"]

FROM node:22-alpine
ENV NODE_ENV=production PORT=3000 DATA_DIR=/app/data-store
WORKDIR /app
LABEL org.opencontainers.image.title="Rwanda Connect" \
      org.opencontainers.image.description="Farmer and veterinarian support platform" \
      org.opencontainers.image.version="1.0.0"
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node seed ./seed
COPY --chown=node:node db ./db
RUN mkdir -p /app/data-store && chown node:node /app/data-store
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "src/server.js"]
