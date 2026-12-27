# Build stage
FROM node:20-alpine AS builder

WORKDIR /usr/src/app

# Install dependencies from the lockfile before the source is copied, so a
# source-only change reuses the installed layer. `npm ci` (not `npm install`)
# keeps the image reproducible and skips dependency resolution entirely.
#
# --ignore-scripts matters here: package.json sets postinstall to `npm run
# build`, and at this point the image holds package.json and nothing else, so
# that compile would run with no tsconfig and no src and fail. The explicit
# `npm run build` below does the compiling, once, after the source arrives.
COPY package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

# Build the TypeScript code
COPY . .
RUN npm run build

# Production stage
FROM node:20-alpine

WORKDIR /usr/src/app

# Copy the compiled output BEFORE installing. This is what serialises the two
# stages: without an edge back to the builder, BuildKit runs this stage's
# install at the same time as the builder's, and two concurrent installs of
# ~460 packages exhaust the 1 GiB production VM — on 2026-12-14 the builder
# install died with ECONNRESET after 14 minutes of swap thrash while the npm
# registry itself was answering in under 200ms.
COPY --from=builder /usr/src/app/dist ./dist

COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Create necessary directories for the application. `archives` must exist in
# the image: store deletion writes a full archive before destroying anything,
# and on a host where ./archives was never created the bind mount lands broken
# and even a recursive mkdir fails — every deletion then 500s.
RUN mkdir -p uploads public/images archives

# Expose the application port
EXPOSE 5000

# Node itself, not `npm start`: npm would sit beside it holding about 40 MB
# for nothing, and Docker's stop signal would reach npm, not the shutdown code.
CMD ["node", "dist/index.js"]
