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
  { path: '/', status: 200, type: /text\/html/, body: /<title>/ },
  { path: '/en/', status: 200, type: /text\/html/ },
  { path: '/podcast/', status: 200, type: /text\/html/ },
  { path: '/podcast.xml', status: 200, type: /xml/, body: /<item>/ },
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
    if (check.body && !check.body.test(await res.text())) {
      problems.push('body does not match');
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
