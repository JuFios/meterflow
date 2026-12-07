FROM node:24-alpine
WORKDIR /app
ARG NEXT_PUBLIC_API_URL=http://localhost:3001
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/web apps/web
RUN npm ci --workspace @meterflow/web --include-workspace-root && npm run build -w @meterflow/web
CMD ["npm", "start", "-w", "@meterflow/web"]
