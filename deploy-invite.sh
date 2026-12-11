#!/usr/bin/env bash
set -euo pipefail
set +x

: "${MEDIA_DROP_PUBLIC_ORIGIN:?Set MEDIA_DROP_PUBLIC_ORIGIN}"
: "${MEDIA_DROP_SECRET_PROJECT:?Set MEDIA_DROP_SECRET_PROJECT}"
: "${MEDIA_DROP_ADMIN_SECRET:?Set MEDIA_DROP_ADMIN_SECRET}"

admin_verifier=$(gcloud secrets versions access "${MEDIA_DROP_ADMIN_SECRET_VERSION:-latest}" \
  --project="$MEDIA_DROP_SECRET_PROJECT" --secret="$MEDIA_DROP_ADMIN_SECRET" --quiet)

if [[ ! $admin_verifier =~ ^scrypt:[a-f0-9]{64}:[a-f0-9]{64}$ ]]; then
  printf '%s\n' 'Secret Manager did not return a valid admin password verifier.' >&2
  exit 1
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
ADMIN_PASSWORD_VERIFIER="$admin_verifier" docker compose -f compose.yaml -f compose.invite.yaml "$@" up -d --build
