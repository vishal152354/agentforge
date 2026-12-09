FROM oven/bun:1.4.5
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile && bun run --filter @agentforge/dashboard build
ENV NODE_ENV=production
CMD ["bun", "apps/server/src/index.ts"]
