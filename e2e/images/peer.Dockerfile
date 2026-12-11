FROM node:24-bookworm-slim

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# The test fleet reaches its coordinator at http://coordinator:7347 on the compose
# network. Devices refuse plain http to another host unless this is set.
ENV CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP=1
# Scenarios drive each device through its viewer, which listens on 0.0.0.0 so the test
# runner can reach it. A viewer on a network address refuses sharing, sync and admin
# changes unless this is set.
ENV CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN=1

RUN corepack enable

WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json biome.json drizzle.config.ts ./
COPY packages ./packages
COPY e2e ./e2e
COPY scripts ./scripts
COPY docs ./docs

RUN pnpm install --frozen-lockfile

CMD ["sleep", "infinity"]
