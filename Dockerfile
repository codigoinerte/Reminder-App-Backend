# syntax=docker/dockerfile:1
#
# Backend WhatsApp Scheduler — imagen de producción en 3 etapas.
#
#   deps     solo dependencias de PRODUCCIÓN (sin typescript, vitest, tsx…).
#   build    instala todo y compila TypeScript a JavaScript (dist/).
#   runtime  node:alpine + node_modules de producción + dist/. Nada de código fuente,
#            compilador ni herramientas de desarrollo; corre como usuario `node`.
#
# Las etapas deps y build se cachean por separado: si solo cambias código, no se
# vuelven a descargar las dependencias.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-alpine AS base
WORKDIR /app

# ---- deps: dependencias de producción ----
FROM base AS deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

# ---- build: compila TypeScript ----
FROM base AS build
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---- runtime: lo mínimo para ejecutar ----
FROM base AS runtime
ENV NODE_ENV=production
COPY --from=deps  --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./

# Sin privilegios de root dentro del contenedor.
USER node

# El puerto real lo define PORT en el entorno; 3000 por defecto.
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health" >/dev/null || exit 1

# Migración (una vez): docker compose run --rm backend npm run migrate:prod
CMD ["node", "dist/index.js"]
