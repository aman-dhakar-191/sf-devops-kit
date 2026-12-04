'use strict';
// Tiny GitHub REST client (Node 18+ fetch, no dependencies).

function client({ token = process.env.KIT_GITHUB_TOKEN, apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com' } = {}) {
  if (!token) throw new Error('No GitHub token (github-token input is empty).');
  async function request(method, path, body) {
    const res = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'sf-devops-kit',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`GitHub API ${method} ${path} failed: ${res.status} ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return text ? JSON.parse(text) : null;
  }
  async function paginate(path) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= 50; page++) {
      const items = await request('GET', `${path}${sep}per_page=100&page=${page}`);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }
  return { request, paginate };
}

const markerOf = (kind) => `<!-- sf-devops-kit:${kind} -->`;

/** Finds the newest comment by `author` that carries the marker for `kind`. */
async function findComment(gh, repo, issue, kind, author) {
  const comments = await gh.paginate(`/repos/${repo}/issues/${issue}/comments`);
  const mine = comments.filter(
    (c) => String(c.body || '').includes(markerOf(kind)) && (!author || (c.user && c.user.login === author)),
  );
  return mine.length ? mine[mine.length - 1] : null;
}

/** Creates or updates the sf-devops-kit comment of `kind` on a pull request. */
async function upsertComment(gh, repo, issue, kind, body, author) {
  const existing = await findComment(gh, repo, issue, kind, author);
  if (existing) {
    await gh.request('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body });
    return { action: 'updated', id: existing.id, url: existing.html_url };
  }
  const created = await gh.request('POST', `/repos/${repo}/issues/${issue}/comments`, { body });
  return { action: 'created', id: created.id, url: created.html_url };
}

module.exports = { client, findComment, upsertComment, markerOf };
