# Reader: single compiled Bun executable serving Solid SSR, RPC, and the scheduler.
# Build from the repository root; see .dockerignore.

FROM oven/bun:1.4.5 AS builder
# The project ingestion key is public (browser apps ship it); the builder only
# needs it to upload source maps and report the deploy. The final image gets it
# at runtime from the environment, never from this build arg.
ARG HONEYBADGER_API_KEY=""
ENV HONEYBADGER_API_KEY=$HONEYBADGER_API_KEY
ENV HONEYBADGER_UPLOAD_SOURCE_MAPS=1
ENV HONEYBADGER_DEPLOY=1
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build:binary && mkdir -p /app/empty-data

# Distroless has glibc + libm + the loader (all a compiled Bun binary needs),
# with no shell, package manager, or Bun install. Create /data here so a bare
# `docker run` has a writable owner; compose mounts its volume over it.
FROM gcr.io/distroless/base-debian12
WORKDIR /app
COPY --from=builder /app/spfy-rss /app/spfy-rss
COPY --from=builder --chown=1000:1000 /app/empty-data /data
ENV NODE_ENV=production
ENV PORT=3000
ENV READER_DB_PATH=/data/reader.sqlite
USER 1000:1000
CMD ["/app/spfy-rss"]
