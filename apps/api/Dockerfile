# API image (localhost dev). Build context = repo root (npm workspaces).
# Ruling: the runtime keeps the full (incl. dev) dependency tree so the prisma
# CLI is available for `migrate deploy` at boot; this is a dev image, not a
# production image (production image optimization is post-MVP).
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN npm run build -w @cms/shared \
 && npm run prisma:generate -w @cms/api \
 && npm run build -w @cms/api

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=development
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/shared packages/shared
COPY --from=build /app/apps/api/package.json apps/api/
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/api/prisma apps/api/prisma
RUN addgroup -S cms && adduser -S cms -G cms && chown -R cms:cms /app
USER cms
WORKDIR /app/apps/api
# Forward-only migrations, then serve. Fails the container on migration error.
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main.js"]
