# =========================================================
# VoTex Hardened Multi-Stage Production Dockerfile
# =========================================================

# Stage 1: Build Frontend & Backend Bundles
FROM node:22-alpine AS builder

WORKDIR /app

# Copy package manifests and build configs
COPY package*.json tsconfig.json vite.config.ts ./

# Install all dependencies (including devDependencies for build)
RUN npm ci

# Copy application source code
COPY . .

# Execute complete build pipeline (clean, build:client, build:server)
ENV NODE_ENV=production
RUN npm run build

# Stage 2: Minimal Non-Root Production Runtime
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

# Install production dependencies only
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy built bundles from builder stage with non-root ownership
COPY --from=builder --chown=node:node /app/dist ./dist

# Drop root privileges
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.cjs"]
