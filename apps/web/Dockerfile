# Web image (localhost dev). Build context = repo root (npm workspaces).
# Uses Next.js standalone output (output: 'standalone' in next.config.ts).
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
# Baked in at build time: where the browser reaches the API (host ports).
ARG NEXT_PUBLIC_API_URL=http://localhost:3001/api/v1
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
# Baked in at build time: where the browser reaches the chat WebSocket gateway.
ARG NEXT_PUBLIC_WS_URL=ws://localhost:3001/api/v1/ws
ENV NEXT_PUBLIC_WS_URL=${NEXT_PUBLIC_WS_URL}
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN npm run build -w @cms/shared && npm run build -w @cms/web

FROM node:24-alpine AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
RUN addgroup -S cms && adduser -S cms -G cms && chown -R cms:cms /app
USER cms
CMD ["node", "apps/web/server.js"]
