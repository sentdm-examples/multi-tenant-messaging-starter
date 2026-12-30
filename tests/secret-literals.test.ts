import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fakeWhsec } from './fake-secret';

// A scanner reads `whsec_` followed by base64 as a real signing secret, so no tracked file may hold one.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PATTERN = /whsec_[A-Za-z0-9+/=]{8,}/g;
// Paths allowed to hold a literal. Add one only with a comment that says why. Empty on purpose.
const ALLOWLIST = new Set<string>();

test('no tracked file holds a contiguous webhook secret', () => {
  const names = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT }).toString().split('\0').filter(Boolean);
  const found: string[] = [];
  for (const name of names) {
    if (ALLOWLIST.has(name)) continue;
    let text: string;
    try {
      text = readFileSync(join(ROOT, name)).toString('utf8');
    } catch {
      continue;
    }
    for (const match of text.matchAll(PATTERN)) {
      found.push(`${name}:${text.slice(0, match.index).split('\n').length}`);
    }
  }
  assert.deepEqual(found, [], `Build webhook secrets at run time with fakeWhsec from tests/fake-secret.ts: ${found.join(', ')}`);
});

test('the helper makes a secret in the Sent form', () => {
  const secret = fakeWhsec('example-label');
  assert.match(secret, /^whsec_[A-Za-z0-9+/=]{8,}$/);
  assert.equal(secret, fakeWhsec('example-label'));
});
