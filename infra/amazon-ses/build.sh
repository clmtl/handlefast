#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
npm exec --yes --package=esbuild@0.27.0 -- esbuild infra/amazon-ses/inbound.mjs \
  --bundle --platform=node --target=node22 --format=cjs --external:@aws-sdk/client-s3 \
  --outfile=infra/amazon-ses/.lambda/inbound.js
