# Stage 1: Build
FROM node:20-alpine AS builder
WORKDIR /app

RUN apk add --no-cache openssl

COPY package*.json ./
COPY prisma ./prisma/

# Always include devDependencies (typescript, prisma CLI, @types/*) even if host passes NODE_ENV=production
RUN npm ci --include=dev

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src/

RUN ./node_modules/.bin/prisma generate
RUN npm run build

# Stage 2: Production runtime
FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV HOME=/tmp
RUN apk add --no-cache openssl

RUN addgroup -g 1001 -S nodejs && adduser -S tomato -u 1001

COPY --from=builder --chown=tomato:nodejs /app/package*.json ./
COPY --from=builder --chown=tomato:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=tomato:nodejs /app/prisma ./prisma
COPY --from=builder --chown=tomato:nodejs /app/dist ./dist

USER tomato

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1

CMD ["sh", "-c", "./node_modules/.bin/prisma migrate deploy && node dist/server.js"]
