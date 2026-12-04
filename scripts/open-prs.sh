#!/usr/bin/env bash
# open-prs: list the open pull requests into a branch that revalidate should validate again,
# as a JSON array for a matrix. Needs no org and no checkout.
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

branch="$(base_branch)" || exit 1
found="$(kit_node open-prs --base "$branch")" || die "Could not list the open pull requests into $branch."
prs="$(node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).selected))' "$found")"
count="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).selected.length))' "$found")"
skipped="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).skipped.map((s) => s.number).join(","))' "$found")"
node -e 'for (const s of JSON.parse(process.argv[1]).skipped) console.log(`[sf-devops-kit] Skipping pull request #${s.number}: ${s.reason}.`)' "$found"
log "Open pull requests into $branch to validate again: ${count}."
set_output pull-requests "$prs"
set_output count "$count"
set_output skipped "$skipped"
