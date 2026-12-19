# syntax = docker/dockerfile:1

ARG NODE_VERSION=20.18.0
FROM node:${NODE_VERSION}-slim AS base

# Install only the system fonts needed by Sharp/librsvg
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y fonts-dejavu-core fontconfig && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV="production"

# Throw-away build stage (keeps pnpm, build tools, src, and devDependencies out of final image)
FROM base AS build

ARG PNPM_VERSION=10.33.0
RUN npm install -g pnpm@$PNPM_VERSION

RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y build-essential node-gyp pkg-config python-is-python3 && \
    rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod=false

COPY tsconfig.json ./
COPY src ./src

RUN pnpm run build
RUN pnpm prune --prod

# Final lean runtime image for Render Free (faster pull, lower RAM/disk, IPv4-first DNS)
FROM base

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

EXPOSE 3000
CMD [ "node", "--dns-result-order=ipv4first", "dist/app.js" ]
