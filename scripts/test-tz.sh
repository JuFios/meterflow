#!/usr/bin/env bash
# Runs the whole test suite once per time zone. Every zone runs even if an earlier one fails;
# the script exits non-zero and lists the failing zones at the end.
set -uo pipefail

zones=(UTC America/Los_Angeles Asia/Kathmandu Pacific/Kiritimati)
failed=()

for zone in "${zones[@]}"; do
  echo "== TZ=$zone"
  if ! TZ="$zone" EXPECT_TZ="$zone" npm test; then
    failed+=("$zone")
  fi
done

if ((${#failed[@]})); then
  echo "== failed in: ${failed[*]}"
  exit 1
fi
echo "== passed in all ${#zones[@]} time zones"
