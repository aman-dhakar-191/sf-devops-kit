'use strict';
// notify: posts a short result card to Slack and/or Microsoft Teams incoming webhooks.
const fs = require('fs');

function tone(status) {
  const s = String(status || '').toLowerCase();
  if (/^(success|succeeded|passed|pass|ok)$/.test(s)) return { word: 'succeeded', emoji: '✅', teams: 'Good' };
  if (/^(failure|failed|fail|error)$/.test(s)) return { word: 'failed', emoji: '❌', teams: 'Attention' };
  if (/^(cancelled|canceled)$/.test(s)) return { word: 'was canceled', emoji: '⚪', teams: 'Default' };
  if (/^(skipped|nochanges)$/.test(s)) return { word: 'had nothing to do', emoji: '⚪', teams: 'Default' };
  return { word: s ? `finished: ${status}` : 'finished', emoji: 'ℹ️', teams: 'Default' };
}

/** "Label: value" lines -> [{ title, value }]; other lines stay as text. */
function parseMessage(text) {
  const facts = [];
  const lines = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([^:]{1,40}):\s+(.+)$/);
    if (m && !/^https?$/i.test(m[1])) facts.push({ title: m[1].trim(), value: m[2].trim() });
    else lines.push(line);
  }
  return { facts, text: lines.join('\n') };
}

function context(env = process.env, event = {}) {
  const server = env.GITHUB_SERVER_URL || 'https://github.com';
  const repo = env.GITHUB_REPOSITORY || '';
  const pr = event.pull_request;
  return {
    repo,
    workflow: env.GITHUB_WORKFLOW || 'Salesforce',
    ref: pr ? `PR #${pr.number}` : env.GITHUB_REF_NAME || '',
    refUrl: pr ? pr.html_url || `${server}/${repo}/pull/${pr.number}` : repo ? `${server}/${repo}/tree/${env.GITHUB_REF_NAME || ''}` : '',
    prTitle: pr ? pr.title || '' : '',
    actor: env.GITHUB_ACTOR || '',
    runUrl: env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` : '',
    sha: (env.GITHUB_SHA || '').slice(0, 7),
  };
}

function build({ status, title, message }, ctx) {
  const t = tone(status);
  const head = title || `${ctx.workflow} ${t.word}`;
  const { facts, text } = parseMessage(message);
  const base = [];
  if (ctx.repo) base.push({ title: 'Repository', value: ctx.repo });
  if (ctx.ref) base.push({ title: ctx.prTitle ? 'Pull request' : 'Branch', value: ctx.prTitle ? `${ctx.ref}: ${ctx.prTitle}` : ctx.ref });
  if (ctx.actor) base.push({ title: 'By', value: ctx.actor });
  if (ctx.sha) base.push({ title: 'Commit', value: ctx.sha });
  const all = [...base, ...facts];
  return { emoji: t.emoji, color: t.teams, head, text, facts: all };
}

const slackEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function slackPayload(card, ctx) {
  const fields = card.facts.map((f) => `*${slackEsc(f.title)}:* ${slackEsc(f.value)}`).join('\n');
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: `${card.emoji} *${slackEsc(card.head)}*${card.text ? `\n${slackEsc(card.text)}` : ''}` } }];
  if (fields) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: fields } });
  if (ctx.runUrl) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<${ctx.runUrl}|Open the workflow run>` }] });
  return { text: `${card.emoji} ${card.head}`, blocks };
}

function teamsPayload(card, ctx) {
  const body = [{ type: 'TextBlock', text: `${card.emoji} ${card.head}`, weight: 'Bolder', size: 'Medium', wrap: true, color: card.color }];
  if (card.text) body.push({ type: 'TextBlock', text: card.text, wrap: true });
  if (card.facts.length) body.push({ type: 'FactSet', facts: card.facts });
  const content = { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body };
  if (ctx.runUrl) content.actions = [{ type: 'Action.OpenUrl', title: 'Open the workflow run', url: ctx.runUrl }];
  return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content }] };
}

async function post(url, payload) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

async function main() {
  const env = process.env;
  const targets = [
    ['Slack', env.KIT_SLACK_WEBHOOK_URL, slackPayload],
    ['Teams', env.KIT_TEAMS_WEBHOOK_URL, teamsPayload],
  ].filter(([, url]) => url);
  if (!targets.length) throw new Error('notify needs slack-webhook-url or teams-webhook-url.');
  let event = {};
  try {
    if (env.GITHUB_EVENT_PATH && fs.existsSync(env.GITHUB_EVENT_PATH)) event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  } catch {}
  const ctx = context(env, event);
  const card = build({ status: env.KIT_NOTIFY_STATUS, title: env.KIT_NOTIFY_TITLE, message: env.KIT_NOTIFY_MESSAGE }, ctx);
  let failed = 0;
  for (const [name, url, payload] of targets) {
    if (!/^https:\/\//i.test(url)) {
      console.log(`::warning title=sf-devops-kit::The ${name} webhook URL must start with https://; not sent.`);
      failed++;
      continue;
    }
    try {
      await post(url, payload(card, ctx));
      console.log(`[sf-devops-kit] Sent to ${name}.`);
    } catch (e) {
      // Never print the URL: it is the secret.
      console.log(`::warning title=sf-devops-kit::Could not post to ${name}: ${e.message}`);
      failed++;
    }
  }
  if (failed === targets.length) process.exitCode = 1;
}

module.exports = { tone, parseMessage, context, build, slackPayload, teamsPayload, main };
