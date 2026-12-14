# Stage 1: Build NestJS & Prisma Client
FROM node:22-alpine3.22 AS builder
RUN apk add --no-cache libc6-compat openssl
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npx prisma generate
RUN npm run build

# Stage 2: Production runtime (includes pg_dump/pg_restore for DatabaseBackup module)
FROM node:22-alpine3.22 AS runner
RUN apk add --no-cache libc6-compat openssl postgresql15-client
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/tsconfig.json ./tsconfig.json

RUN mkdir -p /app/uploads /app/private-storage/lesson-resources /app/backups

EXPOSE 4000

HEALTHCHECK --interval=20s --timeout=5s --start-period=25s --retries=5 \
  CMD wget -qO- http://127.0.0.1:4000/public/homepage > /dev/null || exit 1

CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/main.js"]
