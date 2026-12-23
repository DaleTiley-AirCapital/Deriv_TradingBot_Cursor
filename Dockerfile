# Optional: docker build --build-arg SKIP_FROZEN_LOCK=1 if lockfile is temporarily out of sync (run `pnpm install` at repo root to fix properly).
ARG SKIP_FROZEN_LOCK=0
ARG PNPM_VERSION=10.33.4

# ── Stage 1: Build the React frontend ─────────────────────────────────────────
FROM node:24-slim AS frontend
ARG SKIP_FROZEN_LOCK
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY tsconfig.base.json tsconfig.json ./
COPY scripts/                    ./scripts/
COPY lib/                        ./lib/
COPY artifacts/deriv-quant/      ./artifacts/deriv-quant/

RUN if [ "$SKIP_FROZEN_LOCK" = "1" ]; then \
      echo "[Dockerfile] SKIP_FROZEN_LOCK=1 — pnpm install without frozen lockfile (local debug only)"; \
      pnpm install; \
    else \
      pnpm install --frozen-lockfile || { \
        echo >&2 ""; \
        echo >&2 "pnpm lockfile does not match package.json. From the repo root run:"; \
        echo >&2 "  pnpm install"; \
        echo >&2 "then commit pnpm-lock.yaml. Or rebuild with: --build-arg SKIP_FROZEN_LOCK=1"; \
        echo >&2 ""; \
        exit 1; \
      }; \
    fi

# BASE_PATH=/ so the app is served at the root.
# PORT is required by the vite config validator (not used at build time).
ENV BASE_PATH=/
ENV PORT=3000
ENV NODE_ENV=production

RUN pnpm --filter @workspace/deriv-quant run build

# ── Stage 2: Build the API server bundle ──────────────────────────────────────
FROM node:24-slim AS api-build
# A disposable loopback-only cluster for the ledger replay. No database software enters the runtime image.
RUN apt-get update && apt-get install -y --no-install-recommends postgresql && rm -rf /var/lib/apt/lists/*
ARG SKIP_FROZEN_LOCK
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY tsconfig.base.json tsconfig.json ./
COPY scripts/                    ./scripts/
COPY lib/                        ./lib/
COPY artifacts/                  ./artifacts/

RUN if [ "$SKIP_FROZEN_LOCK" = "1" ]; then \
      echo "[Dockerfile] SKIP_FROZEN_LOCK=1 — pnpm install without frozen lockfile (local debug only)"; \
      pnpm install; \
    else \
      pnpm install --frozen-lockfile || { \
        echo >&2 ""; \
        echo >&2 "pnpm lockfile does not match package.json. From the repo root run:"; \
        echo >&2 "  pnpm install"; \
        echo >&2 "then commit pnpm-lock.yaml. Or rebuild with: --build-arg SKIP_FROZEN_LOCK=1"; \
        echo >&2 ""; \
        exit 1; \
      }; \
    fi
RUN pnpm --filter @workspace/api-server exec tsx --test test/optionAccounting.test.ts test/browserAccess.test.ts test/publicMarket.test.ts test/studyStats.test.ts test/paperPerformance.test.ts test/multipliers.test.ts
RUN bash artifacts/api-server/test/replay.sh
RUN pnpm run typecheck:libs && pnpm --filter @workspace/api-server run typecheck
RUN pnpm --filter @workspace/api-server run build

# ── Stage 3: Lean runtime (no pnpm, no node_modules) ─────────────────────────
FROM node:24-slim AS app
RUN apt-get update && apt-get install -y curl --no-install-recommends && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Copy the compiled API server bundle (fully self-contained CJS)
COPY --from=api-build /app/artifacts/api-server/dist ./artifacts/api-server/dist

# Copy the built frontend static files
COPY --from=frontend /app/artifacts/deriv-quant/dist ./artifacts/deriv-quant/dist

ENV NODE_ENV=production
ENV SERVE_FRONTEND=true

CMD ["node", "./artifacts/api-server/dist/index.cjs"]
