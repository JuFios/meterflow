# One image for the API, the migrate job and the webhook worker (docker-compose picks the command).

# Build: every dependency, then compile billing-core and the API.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/billing-core packages/billing-core
COPY apps/api apps/api
RUN npm ci --workspace @meterflow/billing-core --workspace @meterflow/api --include-workspace-root \
 && npm run build:core && npm run build -w @meterflow/api

# Production dependencies only: no compiler, test runner or type packages.
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/billing-core/package.json packages/billing-core/
COPY apps/api/package.json apps/api/
RUN npm ci --omit=dev --workspace @meterflow/billing-core --workspace @meterflow/api --include-workspace-root

# Runtime: compiled code, the SQL migrations and production dependencies, owned by root and run as the unprivileged
# node user, so the process cannot change its own code.
FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules node_modules
COPY packages/billing-core/package.json packages/billing-core/
COPY --from=build /app/packages/billing-core/dist packages/billing-core/dist
COPY apps/api/package.json apps/api/
COPY apps/api/migrations apps/api/migrations
COPY --from=build /app/apps/api/dist apps/api/dist
USER node
CMD ["node", "apps/api/dist/main"]
