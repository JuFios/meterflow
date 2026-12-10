# Build: every dependency, then the production build of the dashboard. NEXT_PUBLIC_API_URL is compiled into it.
FROM node:24-alpine AS build
WORKDIR /app
ARG NEXT_PUBLIC_API_URL=http://localhost:3001
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/web apps/web
RUN npm ci --workspace @meterflow/web --include-workspace-root && npm run build -w @meterflow/web \
 && rm -rf apps/web/.next/cache

# Production dependencies only: no test, lint or type packages.
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --workspace @meterflow/web --include-workspace-root

# Runtime: the build output and production dependencies, owned by root and run as the unprivileged node user. Only
# .next/cache belongs to that user, because Next.js may write its cache there; the compiled server code stays read-only.
FROM node:24-alpine
WORKDIR /app
ARG NEXT_PUBLIC_API_URL=http://localhost:3001
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
COPY package.json ./
COPY --from=deps /app/node_modules node_modules
COPY apps/web/package.json apps/web/next.config.js apps/web/
COPY --from=build /app/apps/web/.next apps/web/.next
RUN mkdir apps/web/.next/cache && chown node:node apps/web/.next/cache
USER node
CMD ["npm", "start", "-w", "@meterflow/web"]
