#!/usr/bin/env node
// Checks the built HTML against its own CSP. Run after `npm run build`.
//
// The policy is a per-page <meta>, with a SHA-256 for each inline script Astro
// emitted. A hand-written inline script (the speculation rules in MainLayout)
// gets no hash, and the build still passes: the only symptom was a CSP error in
// the browser console on every page, and a prefetch that never ran. This turns
// that into a failed step.
//
// A script is fine when it is external, when its type never executes
// (`application/ld+json`), when its sha256 is in `script-src`, or when it is
// speculation rules and `script-src` carries 'inline-speculation-rules'.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.argv[2] ?? '.cloudflare/output/v1/workers/default/assets';
const INERT_TYPES = new Set(['application/ld+json']);

if (!existsSync(ROOT)) {
  console.error(
    `[verify] no build output at ${ROOT} — run npm run build first`,
  );
  process.exit(1);
}

function* htmlFiles(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* htmlFiles(path);
    else if (name.endsWith('.html')) yield path;
  }
}

const problems = [];
let pages = 0;

for (const file of htmlFiles(ROOT)) {
  const html = readFileSync(file, 'utf8');
  const meta = html.match(
    /<meta http-equiv="content-security-policy" content="([^"]*)"/i,
  );
  const page = relative(ROOT, file);
  if (!meta) {
    // 404.html and similar still ship the policy, so a missing one is a defect.
    problems.push(`${page}: no CSP meta`);
    continue;
  }
  pages++;
  const scriptSrc =
    meta[1].split(';').find((d) => d.trim().startsWith('script-src')) ?? '';

  for (const script of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    const attrs = script[1] ?? '';
    const type = /\btype="([^"]*)"/.exec(attrs)?.[1] ?? '';
    if (/\bsrc=/.test(attrs) || INERT_TYPES.has(type)) continue;
    if (type === 'speculationrules') {
      if (!scriptSrc.includes("'inline-speculation-rules'")) {
        problems.push(
          `${page}: speculation rules without 'inline-speculation-rules' in script-src`,
        );
      }
      continue;
    }
    const hash = createHash('sha256')
      .update(script[2] ?? '')
      .digest('base64');
    if (!scriptSrc.includes(`'sha256-${hash}'`)) {
      problems.push(
        `${page}: inline <script${attrs}> has no hash in script-src (sha256-${hash.slice(0, 12)}…)`,
      );
    }
  }
}

if (!pages) problems.push('no HTML pages found');

if (problems.length) {
  // The same defect repeats on every page; report each once, with a count.
  const grouped = new Map();
  for (const problem of problems) {
    const [page, ...rest] = problem.split(': ');
    const key = rest.join(': ') || page;
    grouped.set(key, [...(grouped.get(key) ?? []), page]);
  }
  console.error(`[verify] ${problems.length} problem(s) on ${pages} pages:`);
  for (const [key, where] of grouped) {
    const sample = where.slice(0, 3).join(', ');
    console.error(`  - ${key} (${where.length}×, e.g. ${sample})`);
  }
  process.exit(1);
}
console.log(
  `[verify] ${pages} pages: every inline script is covered by its CSP`,
);
