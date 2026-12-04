#!/usr/bin/env bash
# notify: posts a result to Slack and/or Microsoft Teams through incoming webhooks.
# Needs no Salesforce CLI. Run it with `if: always()` so failures are reported too.
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ -n "${KIT_SLACK_WEBHOOK_URL:-}${KIT_TEAMS_WEBHOOK_URL:-}" ]] || die "notify needs slack-webhook-url or teams-webhook-url (store them in secrets)."
kit_node notify || die "Could not send the notification; see the warnings above."
