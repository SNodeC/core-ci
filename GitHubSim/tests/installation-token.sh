#!/usr/bin/env bash
set -euo pipefail
origin=$1
key=$2
shift 2

b64(){ openssl base64 -A | tr '+/' '-_' | tr -d '='; }
now=$(date +%s)
header=$(printf '%s' '{"alg":"RS256","typ":"JWT"}' | b64)
claims=$(jq -cn --argjson now "$now" '{iss:"123",iat:($now - 60),exp:($now + 540)}' | b64)
sig=$(printf '%s' "$header.$claims" | openssl dgst -sha256 -sign "$key" | b64)
curl --noproxy '*' -fsS --max-time 4 "$@" -X POST -H "Authorization: Bearer $header.$claims.$sig" \
    "$origin/app/installations/42/access_tokens" | jq -er .token
