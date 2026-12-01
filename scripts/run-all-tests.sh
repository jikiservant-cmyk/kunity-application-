#!/usr/bin/env bash
# Run every suite with the runner it documents, and report a truthful tally.
#
# WHY THIS SCRIPT EXISTS
#
#   Several suites install a `register()` resolve hook (test/lib/ts-resolve.mjs)
#   that swaps in a fake Supabase client. `tsx` conflicts with that hook, so
#   running those under tsx silently lets the route make real network calls and
#   the suite fails for a reason that has nothing to do with the code. Running
#   each suite the way its own header says is the only honest baseline.
#
#   Suites that name `ts-resolve` in their header get `node --import`.
#   Everything else gets tsx (for the .ts imports).
#
# Usage:  ./scripts/run-all-tests.sh [output-dir]
# Exit:   0 only when every suite that CAN run passes.

set -uo pipefail
cd "$(dirname "$0")/.."

OUT="${1:-.test-logs}"
rm -rf "$OUT"; mkdir -p "$OUT"

pass=0; fail=0; failed_names=()

for f in test/*.mjs; do
  n=$(basename "$f" .mjs)
  if grep -q "ts-resolve" "$f"; then
    RUN=(node --import ./test/lib/ts-resolve.mjs)
  else
    RUN=(npx --yes tsx@4)
  fi

  if timeout 400 "${RUN[@]}" "$f" >"$OUT/$n.log" 2>&1; then
    pass=$((pass+1))
  else
    fail=$((fail+1)); failed_names+=("$n")
  fi
done

echo "passing: $pass   failing: $fail"
if [ "$fail" -gt 0 ]; then
  echo
  echo "failing suites (logs in $OUT/):"
  for n in "${failed_names[@]}"; do
    printf '  - %-40s %s\n' "$n" "$(grep -m1 -oE 'AssertionError|ERR_MODULE_NOT_FOUND|fetch failed|never became ready|RESULT: [0-9]+ passed, [0-9]+ failed|[0-9]+ passed, [0-9]+ failed' "$OUT/$n.log" | head -1)"
  done
  exit 1
fi
exit 0
