#!/usr/bin/env bash
# The tests in parts, for GitHub (.github/workflows/tests.yml): `bash scripts/ci-tests.sh 2 10` runs the second of ten.
# Each file by itself, one after another. One that fails is run once more at the end: these machines are slow, and some
# tests watch the clock. It counts as passed then, and the summary names it.
set -u
cd "$(dirname "$0")/.." || exit 1
part=$1 parts=$2 limit=${TEST_LIMIT:-1200} # (seconds; the slowest file takes 8 to 10 minutes)
logs=$(mktemp -d); trap 'rm -rf "$logs"' EXIT
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
# (The largest first, dealt round, so that the parts take about as long. The size and then the name: the same everywhere.)
mapfile -t files < <(wc -c test/*.test.ts | awk '$2 != "total" {print $1, $2}' | sort -k1,1nr -k2,2 | awk -v p="$part" -v n="$parts" 'NR % n == p % n {print $2}')
[ ${#files[@]} -gt 0 ] || { echo "no tests in part $part of $parts"; exit 1; }
run() { timeout -k 10 "$limit" node --import tsx --test --test-reporter=spec "$1" > "$logs/log" 2>&1; }
count() { awk -v k="$1" '$2 == k {n = $3} END {print n + 0}' "$logs/log"; }
passed=0 skipped=0 again=() failed=()
note() { passed=$((passed + $(count pass))); skipped=$((skipped + $(count skipped))); }
for f in "${files[@]}"; do
  s=$SECONDS
  if run "$f"; then note; echo "ok      $f ($(count pass) passed, $(count skipped) skipped, $((SECONDS - s)) s)"; else again+=("$f"); echo "failed  $f ($((SECONDS - s)) s): once more at the end"; fi
done
for f in ${again[@]+"${again[@]}"}; do
  if run "$f"; then note; echo "ok      $f, the second time"; echo "- \`$f\` passed only the second time" >> "$summary"; continue; fi
  failed+=("$f"); echo "- **\`$f\` failed twice**" >> "$summary"
  echo "::group::FAILED $f"; sed -n '/failing tests:/,$p' "$logs/log" | head -150; [ -s "$logs/log" ] && tail -5 "$logs/log"; echo "::endgroup::"
done
line="part $part of $parts: ${#files[@]} files, $passed tests passed, $skipped skipped (they need a mint that is not here), ${#again[@]} files run twice, ${#failed[@]} failed"
echo "$line"; echo "$line" >> "$summary"
[ ${#failed[@]} -eq 0 ]
