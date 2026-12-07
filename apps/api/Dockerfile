FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/billing-core packages/billing-core
COPY apps/api apps/api
RUN npm install --workspace @meterflow/billing-core --workspace @meterflow/api --include-workspace-root \
 && npm run build:core && npm run build -w @meterflow/api
CMD ["node", "apps/api/dist/main"]
