import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SECURITY_HEADERS } from '~/lib/security-headers';

// public/_headers covers static assets, the middleware covers Worker responses.
// Both must say the same thing, or a page and its RSS feed disagree.
test('the middleware headers match the /* block of public/_headers', () => {
  const file = readFileSync('public/_headers', 'utf8');
  const block = file.split(/^(?=\S)/m).find((b) => b.startsWith('/*')) ?? '';
  const fromFile = Object.fromEntries(
    block
      .split('\n')
      .slice(1)
      .map((line) => line.trim().match(/^([\w-]+):\s*(.+)$/))
      .filter(Boolean)
      .map((m) => [m[1].toLowerCase(), m[2]]),
  );

  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(fromFile[name.toLowerCase()], value, name);
  }
});
