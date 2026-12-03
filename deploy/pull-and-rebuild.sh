#!/usr/bin/env bash
# Git-based production deploy — run ON THE VM:
#   ~/salepilot/s-back/deploy/pull-and-rebuild.sh
#
# Pulls the latest main into this checkout, rebuilds the backend image from it,
# recreates the container and health-checks. The server's .env.production and
# uploads/ are untracked, so a pull never touches them.
#
# THE STACK IS NOT IN THIS REPO. The compose file that owns the running
# containers lives in the PARENT directory (~/salepilot), its backend service
# is called `backend`, and it reads ~/salepilot/.env.production. This repo also
# contains a docker-compose.prod.yml, but nothing on the server uses it — it
# declares a service named `s-back` and would pick up this repo's own .env.
# Until 2026-12-01 this script pointed at that one, so step 2 always failed
# while step 1 had already moved git forward: the checkout looked deployed and
# wasn't. If you change paths here, read them off the live container instead of
# guessing:
#   sudo docker inspect salepilot-backend \
#     --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}'
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"     # the git checkout = the build context
STACK_DIR="$(cd "$REPO_DIR/.." && pwd)"          # holds docker-compose.prod.yml + .env.production
COMPOSE_FILE="$STACK_DIR/docker-compose.prod.yml"
SERVICE="backend"
CONTAINER="salepilot-backend"
HEALTH_URL="http://127.0.0.1:5000/api/health"

echo "[1/4] Preflight..."
if [ ! -f "$COMPOSE_FILE" ]; then
    echo "  no compose file at $COMPOSE_FILE" >&2
    exit 1
fi
if ! sudo docker compose -f "$COMPOSE_FILE" config --services | grep -qx "$SERVICE"; then
    echo "  service '$SERVICE' is not in $COMPOSE_FILE. Defined services:" >&2
    sudo docker compose -f "$COMPOSE_FILE" config --services >&2
    exit 1
fi
echo "  stack:   $COMPOSE_FILE (service '$SERVICE')"
echo "  context: $REPO_DIR"

echo "[2/4] Pulling latest main..."
cd "$REPO_DIR"
BEFORE_SHA="$(git rev-parse --short HEAD)"
git pull --ff-only origin main
AFTER_SHA="$(git rev-parse --short HEAD)"
if [ "$BEFORE_SHA" = "$AFTER_SHA" ]; then
    echo "  already at $AFTER_SHA — rebuilding anyway"
else
    echo "  $BEFORE_SHA -> $AFTER_SHA"
fi

echo "[3/4] Rebuilding '$SERVICE' (npm install + tsc inside the image; ~3 min on an e2-micro)..."
IMAGE_BEFORE="$(sudo docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null || echo none)"
sudo docker compose -f "$COMPOSE_FILE" up -d --build "$SERVICE"
IMAGE_AFTER="$(sudo docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null || echo none)"

echo "[4/4] Health check..."
# The backend runs migrations and seeding before it listens, so a flat sleep is
# not enough on a cold start — poll instead.
for attempt in $(seq 1 20); do
    if curl -sf -m 5 "$HEALTH_URL" > /dev/null; then
        break
    fi
    if [ "$attempt" = 20 ]; then
        echo ""
        echo "HEALTH CHECK FAILED after ~60s — inspect with: sudo docker logs --tail 50 $CONTAINER" >&2
        exit 1
    fi
    sleep 3
done
curl -sf -m 5 "$HEALTH_URL"
echo ""

if [ "$IMAGE_BEFORE" = "$IMAGE_AFTER" ]; then
    echo "WARNING: the container is still running image $IMAGE_AFTER — nothing was replaced." >&2
    echo "         git is now at $AFTER_SHA, which the running image may NOT contain." >&2
fi
echo "DEPLOY_OK — running commit: $AFTER_SHA"
