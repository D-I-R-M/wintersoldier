#!/usr/bin/env bash
# Build and deploy with AWS SAM.  Usage: scripts/deploy.sh <region> [stage] [ops-email]
# Optional environment overrides: FRONTEND_ORIGIN, MAX_ACTIVE_JOURNEYS, PROVIDER_QUOTA_ALARM_THRESHOLD,
# WATCH_TRAINS, QUOTA_RESET_DAY. Anything not given keeps the value the stack already has (SAM would otherwise
# reset it to the template default, e.g. switching CORS off for the Amplify front end).
set -euo pipefail
REGION="${1:?region required, e.g. ap-south-1}"; STAGE="${2:-prod}"; OPS="${3-__keep__}"
[[ "$STAGE" =~ ^[a-z0-9-]{1,16}$ ]] || { echo "stage must match ^[a-z0-9-]{1,16}$" >&2; exit 1; }
STACK="fog-mode-${STAGE}"

current() {
  local v
  v=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
    --query "Stacks[0].Parameters[?ParameterKey=='$1'].ParameterValue | [0]" --output text 2>/dev/null || true)
  [ "$v" = "None" ] && v=""
  printf '%s' "$v"
}
has_stack=false
aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" >/dev/null 2>&1 && has_stack=true

params=("Stage=${STAGE}")
add() { # name, explicit value or the marker __keep__
  local name="$1" val="$2"
  if [ "$val" = "__keep__" ]; then
    if $has_stack; then val="$(current "$name")"; else val=""; fi
  fi
  # SAM rejects "Name=" with an empty value; every optional string parameter defaults to empty, so omit it.
  if [ -n "$val" ]; then params+=("${name}=${val}"); fi
}
add OpsEmail "$OPS"
add FrontendOrigin "${FRONTEND_ORIGIN-__keep__}"
add MaxActiveJourneys "${MAX_ACTIVE_JOURNEYS-__keep__}"
add ProviderQuotaAlarmThreshold "${PROVIDER_QUOTA_ALARM_THRESHOLD-__keep__}"
add WatchTrains "${WATCH_TRAINS-__keep__}"
add QuotaResetDay "${QUOTA_RESET_DAY-__keep__}"
echo "Parameters: ${params[*]}"

npm ci && npm run validate && npm run build
sam deploy --template-file template.yaml --stack-name "$STACK" --region "$REGION" \
  --capabilities CAPABILITY_IAM --resolve-s3 --no-confirm-changeset --no-fail-on-empty-changeset \
  --parameter-overrides "${params[@]}"
aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs" --output table
