# Notifications

`command: notify` posts a short result card to Slack, Microsoft Teams, or both, through
incoming webhooks. It needs no org and no Salesforce CLI. Put the webhook URLs in secrets.

```yaml
      - name: Tell the team
        if: always()
        uses: aman-dhakar-191/sf-devops-kit@v1
        with:
          command: notify
          slack-webhook-url: ${{ secrets.SLACK_WEBHOOK_URL }}
          teams-webhook-url: ${{ secrets.TEAMS_WEBHOOK_URL }}
          notify-status: ${{ job.status }}
          notify-title: Production deploy ${{ job.status }}
          notify-message: |
            Deploy type: ${{ steps.deploy.outputs.deploy-type }}
            Tests run: ${{ steps.deploy.outputs.tests-run }}
            Coverage: ${{ steps.deploy.outputs.coverage }}%
```

The card shows the title, the repository, the pull request or branch, who triggered it, the
commit, a link to the workflow run, and each `Label: value` line of `notify-message` as a fact.
Other lines are shown as text.

`notify-status` sets the icon and colour: `success`/`Succeeded`, `failure`/`Failed`,
`cancelled`, or `skipped`/`NoChanges`.

## Webhooks

- **Slack:** create an app with
  [incoming webhooks](https://api.slack.com/messaging/webhooks) and copy the URL.
- **Teams:** in the channel, add the Workflows template "Post to a channel when a webhook
  request is received" and copy its URL. Office 365 connector webhooks are being retired by
  Microsoft; the Workflows URL takes the same Adaptive Card.

A webhook that fails gives a warning. The step fails only when every webhook fails, so a chat
outage doesn't fail a deploy. Webhook URLs are never printed.
