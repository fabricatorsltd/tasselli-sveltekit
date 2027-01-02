#!/usr/bin/env bash
# Scans the dependencies and the source with EUProvGuard, for a release and every day:
# supply-chain.sh <version> <folder of the reports>.
# The root lock file holds every workspace package and tool, so one scan covers the whole Kit. Fails on an open finding
# and on an incomplete scan, and writes which one it was to GITHUB_OUTPUT.
set -euo pipefail
version=$1
reports=$2
euprovguard_version=v1.4.0
euprovguard_sha256=b1913c77bd3481c625d5e367352808e9876cf077737c182176909b5834933b2f
mkdir -p "$reports"

scanner=${EUPROVGUARD:-}
if [ -z "$scanner" ]; then
    scanner="$RUNNER_TEMP/euprovguard"
    curl -fsSL -o "$scanner" \
        "https://github.com/fabricatorsltd/euprovguard/releases/download/$euprovguard_version/euprovguard-linux-amd64"
    echo "$euprovguard_sha256  $scanner" | sha256sum -c -
    chmod +x "$scanner"
fi

# One line per open finding. The place of a source finding is its file and
# text, so that a moved line is not a new finding.
open_findings='.vulnerabilities[]? | (.properties // [] | map({(.name): .value}) | add // {}) as $p |
    select($p["euprovguard:sast:status"] != "accepted") |
    [$project, $p["euprovguard:sast:rule"] // .id, $p["euprovguard:sast:file"], $p["euprovguard:sast:text"]] | @json'

pending=('tasselli-sveltekit=.')

# A database that does not answer leaves a scan incomplete: try those projects
# again. A finding needs no second look.
findings=
for attempt in 1 2 3; do
    incomplete=()
    for entry in "${pending[@]}"; do
        project=${entry%%=*}
        sbom="$reports/$project.sbom.json"
        rm -f "$sbom"
        if "$scanner" -path "${entry#*=}" -name "$project" -version-tag "$version" -workers 2 \
            -fail-on-findings -output "$sbom" -text-report "$reports/$project.txt"; then
            continue
        fi
        found=
        if [ -s "$sbom" ]; then
            found=$(jq -r --arg project "$project" "$open_findings" "$sbom")
        fi
        if [ -z "$found" ] ||
            jq -e '[.metadata.properties[]? | select(.name == "euprovguard:scan:degraded")] != []' "$sbom" > /dev/null; then
            incomplete+=("$entry")
        fi
        if [ -n "$found" ]; then
            echo "::error::EUProvGuard found open findings in $project."
            findings+="$found"$'\n'
        fi
    done
    if [ ${#incomplete[@]} -eq 0 ]; then
        break
    fi
    pending=("${incomplete[@]}")
    if [ "$attempt" != 3 ]; then
        sleep "${SCAN_RETRY_SECONDS:-60}"
    fi
done

result=clean
if [ -n "$findings" ]; then
    result=findings
fi
if [ ${#incomplete[@]} -gt 0 ]; then
    result=incomplete
    if [ -n "$findings" ]; then
        result=partial
    fi
    for entry in "${incomplete[@]}"; do
        echo "::error::The scan of ${entry%%=*} is incomplete."
    done
fi
# One short hash per finding, so that the issue can tell a new one from a known
# one without naming either.
keys=$(printf '%s' "$findings" | LC_ALL=C sort -u | while IFS= read -r finding; do
    printf '%s' "$finding" | shasum -a 256 | cut -c 1-16
done | LC_ALL=C sort | paste -s -d , -)
printf 'result=%s\nkeys=%s\n' "$result" "$keys" >> "$GITHUB_OUTPUT"
echo "Result: $result"
[ "$result" = clean ]
