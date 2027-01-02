#!/usr/bin/env bash
# Runs the daily supply chain scan and its issue with a scanner and a GitHub
# made of files.
set -euo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir "$fixture/bin"
export TEST_FIXTURE="$fixture"

# Answers each run with the next line of "scans": an exit code and a report.
cat > "$fixture/scanner" <<'SCANNER'
#!/usr/bin/env bash
set -euo pipefail
case " $* " in *' -fail-on-findings '*) ;; *) echo 'The scan would not fail.' >&2; exit 2 ;; esac
while [ $# -gt 0 ]; do
    if [ "$1" = -output ]; then output=$2; fi
    shift
done
line=$(head -n 1 "$TEST_FIXTURE/scans")
sed 1d "$TEST_FIXTURE/scans" > "$TEST_FIXTURE/rest"
mv "$TEST_FIXTURE/rest" "$TEST_FIXTURE/scans"
if [ "${line#* }" != none ]; then printf '%s' "${line#* }" > "$output"; fi
exit "${line%% *}"
SCANNER

cat > "$fixture/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
cd "$TEST_FIXTURE"
filter=${*: -1}
bot='{user: {login: "github-actions[bot]"}}'
add() {
    jq --slurpfile new /dev/stdin ". + [\$new[0] + $bot + {number: 8, state: \"open\"}]" "$1" > "$1.new"
    mv "$1.new" "$1"
}
case "$*" in
    *'--method GET'*/issues/8/comments*) jq -r "$filter" comments ;;
    *'--method GET'*/issues/8' '*) jq '.[] | select(.number == 8)' issues | jq -r "$filter" ;;
    *'--method GET'*'state=open'*'creator=github-actions[bot]'*)
        jq 'map(select(.user.login == "github-actions[bot]" and .state == "open"))' issues | jq -r "$filter"
        ;;
    *'--method POST'*/issues/8/comments*) add comments ;;
    *'--method POST'*/issues/8/assignees*)
        jq '{assignees: [.assignees[] | {login: .}]}' > assignees
        if [ -f unassigned ]; then
            jq 'del(.assignees[1])' assignees | jq -r "$filter"
        else
            jq -r "$filter" assignees
        fi
        ;;
    *'--method POST'*/issues' '*) add issues; echo 8 ;;
    *'--method PATCH'*/issues/8' '*'state=closed'*)
        jq 'map(if .number == 8 then .state = "closed" else . end)' issues > issues.new
        mv issues.new issues
        ;;
    *) echo 'Unexpected API call.' >&2; exit 1 ;;
esac
GH
chmod +x "$fixture/scanner" "$fixture/bin/gh"
export PATH="$fixture/bin:$PATH"
export EUPROVGUARD="$fixture/scanner" SCAN_RETRY_SECONDS=0
export GITHUB_SERVER_URL=https://github.com GITHUB_REPOSITORY=fabricatorsltd/tasselli-sveltekit GITHUB_RUN_ID=0

clean='0 {}'
cve='{"id":"CVE-1","properties":null}'
source='{"id":"SAST-001","properties":[{"name":"euprovguard:sast:rule","value":"R-1"},{"name":"euprovguard:sast:file","value":"a"},{"name":"euprovguard:sast:line","value":"LINE"},{"name":"euprovguard:sast:status","value":"STATUS"},{"name":"euprovguard:sast:text","value":"$(exit 9)"}]}'
open=${source/STATUS/open}
degraded='"metadata":{"properties":[{"name":"euprovguard:scan:degraded","value":"no answer"}]}'
partial="1 {$degraded}"
both="1 {\"vulnerabilities\":[$cve,$open]}"
reordered="1 {\"vulnerabilities\":[${open/LINE/7},$cve]}"
one="1 {\"vulnerabilities\":[$cve,${source/STATUS/accepted}]}"
partial_one="1 {$degraded,\"vulnerabilities\":[$cve]}"

reset() {
    rm -f "$fixture/unassigned" "$fixture/assignees"
    # Someone else's issue with the title of ours.
    echo '[{"number":7,"title":"The daily supply chain scan needs attention","body":"","state":"open","user":{"login":"someone"}}]' > "$fixture/issues"
    echo '[]' > "$fixture/comments"
}

# day <name> <result> <exit code of the issue> <open issues> <comments> <scan>...
day() {
    name=$1 expected="$2 $3 $4 $5"
    shift 5
    GITHUB_RUN_ID=$((GITHUB_RUN_ID + 1))
    printf '%s\n' "$@" > "$fixture/scans"
    : > "$fixture/output"
    scan_exit=0
    (cd "$fixture/project" && GITHUB_OUTPUT="$fixture/output" bash "$script_dir/supply-chain.sh" 1.0.0 "$fixture/reports") \
        > /dev/null || scan_exit=$?
    result=$(sed -n 's/^result=//p' "$fixture/output")
    if [ "$scan_exit" != "$([ "$result" = clean ] && echo 0 || echo 1)" ] || [ -s "$fixture/scans" ]; then
        echo "Supply chain scenario failed: $name (exit $scan_exit, $(wc -l < "$fixture/scans") scans left)" >&2
        exit 1
    fi
    issue_exit=0
    RESULT=$result KEYS=$(sed -n 's/^keys=//p' "$fixture/output") \
        bash "$script_dir/supply-chain-issue.sh" > /dev/null || issue_exit=$?
    actual="$result $issue_exit $(jq 'map(select(.number == 8 and .state == "open")) | length' "$fixture/issues") $(jq 'map(select(.user.login != "someone")) | length' "$fixture/comments")"
    if [ "$actual" != "$expected" ]; then
        echo "Supply chain scenario failed: $name ($actual)" >&2
        exit 1
    fi
    echo "Passed: $name"
}

mkdir "$fixture/project"
reset
day 'clean' clean 0 0 0 "$clean"
day 'incomplete, then clean' clean 0 0 0 "$partial" "$clean"
day 'no report, then clean' clean 0 0 0 '1 none' "$clean"
day 'new findings' findings 0 1 0 "$both"
jq -e '.[1].body | contains("/actions/runs/4)") and contains("@pietrodicaprio @mirkobrombin") and (test("CVE|R-1|exit 9") | not)' \
    "$fixture/issues" > /dev/null
jq -e '.assignees | map(.login) == ["pietrodicaprio", "mirkobrombin"]' "$fixture/assignees" > /dev/null
day 'same findings in another order and line' findings 0 1 0 "$reordered"
day 'incomplete with an open issue' incomplete 0 1 0 "$partial" "$partial" '1 none'
day 'same findings after an incomplete day' findings 0 1 0 "$both"
day 'one finding accepted' findings 0 1 1 "$one"
day 'the same one' findings 0 1 1 "$one"

# The key of the next findings, written by someone else.
key=$(jq -r '.[1].body' "$fixture/issues" | sed -n 's/^<!-- supply-chain: \(.*\) -->$/\1/p')
jq --arg body "<!-- supply-chain: $key -->" '. + [{body: $body, user: {login: "someone"}}]' \
    "$fixture/comments" > "$fixture/forged"
mv "$fixture/forged" "$fixture/comments"
day 'forged marker' findings 0 1 2 "$both"
day 'clean again' clean 0 0 3 "$clean"
day 'still clean' clean 0 0 3 "$clean"

reset
day 'incomplete without an issue' incomplete 0 1 0 "$partial" "$partial" "$partial"
day 'findings after an incomplete day' findings 0 1 1 "$one"
reset
day 'incomplete with a finding' partial 0 1 0 "$partial_one" "$partial_one" "$partial_one"
jq -e '.[1].body | contains("has open findings") and contains("may be more")' "$fixture/issues" > /dev/null
day 'the finding after a complete scan' findings 0 1 0 "$one"
day 'two findings' findings 0 1 1 "$both"
day 'incomplete with one of the two' partial 0 1 1 "$partial_one" "$partial_one" "$partial_one"
day 'the two again' findings 0 1 1 "$both"
reset
day 'incomplete at first' incomplete 0 1 0 "$partial" "$partial" "$partial"
day 'still incomplete, with a finding' partial 0 1 1 "$partial_one" "$partial_one" "$partial_one"
day 'the same, still incomplete' partial 0 1 1 "$partial_one" "$partial_one" "$partial_one"
reset
touch "$fixture/unassigned"
day 'one person not assigned' findings 1 1 0 "$both"
reset
RESULT='' KEYS='' bash "$script_dir/supply-chain-issue.sh" > /dev/null
jq -e '.[1].body | contains("did not finish")' "$fixture/issues" > /dev/null
echo 'Passed: a scan that stopped early'
