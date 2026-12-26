#!/usr/bin/env bash
# Build the web app and deploy the whole stack to AWS. With --built, web/dist is ready already (GitHub Actions
# builds it in a job without AWS access). Anything else is passed on to `cdk deploy`.
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" = "--built" ]; then
  shift
else
  echo "==> Building web app"
  (cd web && npm ci && npm run build)
fi

echo "==> Deploying"
(cd infra && npm ci --ignore-scripts && npx --no-install cdk deploy --all --require-approval never "$@")
