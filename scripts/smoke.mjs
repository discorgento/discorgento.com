#!/usr/bin/env node
// Post-deploy smoke test: `node scripts/smoke.mjs https://discorgento.com`.
// Checks the few things whose absence the site would not report by itself: the
// pages answer, the feed is XML, and the community invite still redirects.

const base = (process.argv[2] ?? '').replace(/\/$/, '');
if (!/^https?:\/\//.test(base)) {
  console.error('usage: node scripts/smoke.mjs <base-url>');
  process.exit(2);
}

const checks = [
  {
    path: '/',
    status: 200,
    type: /text\/html/,
    body: /<title>/,
    // The speculation rules only run when the page's own CSP allows them.
    cspMeta: /script-src[^;]*'inline-speculation-rules'/,
  },
  { path: '/en/', status: 200, type: /text\/html/ },
  { path: '/podcast/', status: 200, type: /text\/html/ },
  {
    path: '/podcast.xml',
    status: 200,
    type: /xml/,
    body: /<item>/,
    // Worker responses do not get public/_headers; the middleware adds these.
    headers: {
      'strict-transport-security': /max-age=\d+/,
      'x-content-type-options': /^nosniff$/,
      'referrer-policy': /./,
    },
  },
  {
    path: '/llms.txt',
    status: 200,
    type: /text\/plain/,
    body: /^# discorgento/,
  },
  { path: '/sitemap-index.xml', status: 200, type: /xml/ },
  {
    path: '/discord',
    status: 301,
    location: /^https:\/\/discord\.gg\/[A-Za-z0-9]+$/,
  },
];

let failed = 0;
for (const check of checks) {
  const url = base + check.path;
  const problems = [];
  try {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status !== check.status) problems.push(`status ${res.status}`);
    if (check.type && !check.type.test(res.headers.get('content-type') ?? '')) {
      problems.push(`content-type ${res.headers.get('content-type')}`);
    }
    if (
      check.location &&
      !check.location.test(res.headers.get('location') ?? '')
    ) {
      problems.push(`location ${res.headers.get('location')}`);
    }
    for (const [name, pattern] of Object.entries(check.headers ?? {})) {
      if (!pattern.test(res.headers.get(name) ?? '')) {
        problems.push(
          `header ${name} is ${res.headers.get(name) ?? 'missing'}`,
        );
      }
    }
    if (check.body || check.cspMeta) {
      const text = await res.text();
      if (check.body && !check.body.test(text)) {
        problems.push('body does not match');
      }
      if (check.cspMeta) {
        const meta =
          /http-equiv="content-security-policy" content="([^"]*)"/i.exec(
            text,
          )?.[1];
        if (!meta || !check.cspMeta.test(meta))
          problems.push('CSP does not match');
      }
    }
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  if (problems.length) failed++;
  console.log(
    `${problems.length ? '✖' : '✔'} ${check.path}${problems.length ? ` — ${problems.join(', ')}` : ''}`,
  );
}
process.exit(failed ? 1 : 0);
