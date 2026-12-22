import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DISCORD_INVITE_CODE } from '~/lib/links';

// The invite lives in code (the member counts) and in public/_redirects (the
// /discord link). _redirects is a static file and cannot import the constant.
test('public/_redirects sends /discord to the same invite the site reads', () => {
  const redirects = readFileSync('public/_redirects', 'utf8');
  const line = redirects.split('\n').find((l) => l.startsWith('/discord '));
  assert.ok(line, 'no /discord rule in public/_redirects');
  assert.match(
    line,
    new RegExp(`https://discord\\.gg/${DISCORD_INVITE_CODE}\\s+301`),
  );
});
