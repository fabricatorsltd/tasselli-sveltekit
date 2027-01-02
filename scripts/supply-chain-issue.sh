#!/usr/bin/env bash
# Opens the issue of the daily supply chain scan, comments when the findings
# change and closes it after a clean scan. RESULT is clean, findings, partial
# (findings in a scan that did not finish) or incomplete, and empty when the
# scan stopped early; KEYS has one hash per finding. The issue is public, so it
# never says what was found.
set -euo pipefail
title='The daily supply chain scan needs attention'
assignees=(pietrodicaprio mirkobrombin)
run="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
issues="repos/$GITHUB_REPOSITORY/issues"
bot='github-actions[bot]'

case "${RESULT:-}" in
    clean) text='The daily scan of the dependencies and the source is clean again.' ;;
    findings) text='The daily scan of the dependencies and the source has open findings.' ;;
    partial) text='The daily scan of the dependencies and the source has open findings. It did not finish, so there may be more.' ;;
    *) RESULT=incomplete KEYS=
        text='The daily scan of the dependencies and the source did not finish, so nothing is known for that day.' ;;
esac
body() {
    printf '%s\n\n[Run](%s)\n\n%s\n<!-- supply-chain: %s -->' "$text" "$run" "${assignees[*]/#/@}" "${KEYS:-none}"
}

# Anyone can write this title or marker, so only the text of this workflow's
# own account counts.
read_keys='(.body // "") | [scan("<!-- supply-chain: ([0-9a-f,]+) -->")] | last | .[0]? // empty'
number=$(gh api --method GET --paginate "$issues" -f state=open -f "creator=$bot" -f per_page=100 \
    --jq ".[] | select(.title == \"$title\" and .pull_request == null) | .number" | head -n 1)

if [ -z "$number" ]; then
    if [ "$RESULT" = clean ]; then
        exit 0
    fi
    number=$(jq -n --arg title "$title" --arg body "$(body)" '{title: $title, body: $body}' |
        gh api --method POST "$issues" --input - --jq .number)
    echo "Opened #$number"
    # A second call: a name GitHub does not accept must not prevent the issue.
    # GitHub ignores such a name without an error, hence the comparison.
    assigned=$(jq -n '{assignees: $ARGS.positional}' --args "${assignees[@]}" |
        gh api --method POST "$issues/$number/assignees" --input - --jq '.assignees[].login')
    for assignee in "${assignees[@]}"; do
        if ! grep -qix -- "$assignee" <<< "$assigned"; then
            echo "::error::Issue #$number is not assigned to $assignee: give the account access to the repository."
            exit 1
        fi
    done
    exit 0
fi

# An unfinished scan says nothing new about an issue that is already open.
if [ "$RESULT" = incomplete ]; then
    echo "Already in #$number"
    exit 0
fi
if [ "$RESULT" != clean ]; then
    known=$(gh api --method GET "$issues/$number" --jq "$read_keys" &&
        gh api --method GET --paginate "$issues/$number/comments" -f per_page=100 \
            --jq ".[] | select(.user.login == \"$bot\") | $read_keys")
    known=${known##*$'\n'}
    # A scan that did not finish can add findings, never take them away.
    if [ "$RESULT" = partial ]; then
        KEYS=$(tr , '\n' <<< "$known,$KEYS" | sed '/^$/d' | LC_ALL=C sort -u | paste -s -d , -)
    fi
    if [ "$known" = "$KEYS" ]; then
        echo "Already in #$number"
        exit 0
    fi
fi
jq -n --arg body "$(body)" '{body: $body}' |
    gh api --method POST "$issues/$number/comments" --input - --silent
echo "Added to #$number"
if [ "$RESULT" = clean ]; then
    gh api --method PATCH "$issues/$number" -f state=closed -f state_reason=completed --silent
    echo "Closed #$number"
fi
