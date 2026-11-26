#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.nodenv/shims:$PATH"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

unset FIRESTORE_EMULATOR_HOST FIREBASE_STORAGE_EMULATOR_HOST

# 1. デプロイ用アセットを GCS から差分同期
node admin-tools/sync-deploy-assets.js download

# 2. Astro 本番ビルド
(
  cd web
  PUBLIC_FIREBASE_USE_EMULATOR="false" \
  PUBLIC_FIREBASE_PROJECT_ID="seiun-collection-prd" \
  npm run build:prd
)

# 3. Firebase Hosting へデプロイ
firebase --project=seiun-collection-prd deploy --only hosting
