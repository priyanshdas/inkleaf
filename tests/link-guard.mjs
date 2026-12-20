// SPDX-License-Identifier: GPL-3.0-or-later
// What a link in a PDF is allowed to open. A document can carry any address,
// and its words can say one thing while the address says another, so the list
// is short and everything else is refused.
//
//   node --experimental-strip-types tests/link-guard.mjs      (npm run test:linkguard)

import { safeLink } from '../src/main/safe-link.ts';

let failures = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${label}${!ok && extra ? `\n        ${extra}` : ''}`);
  if (!ok) failures++;
};

console.log('link guard');

// --- what opens --------------------------------------------------------------

check('a web page opens', safeLink('https://example.com/a?b=c') === 'https://example.com/a?b=c');
check('a bare host with a scheme opens', safeLink('http://example.com') === 'http://example.com/');
check('a new email opens', safeLink('mailto:hi@example.com') === 'mailto:hi@example.com');
check('a new email with a subject opens', safeLink('mailto:hi@example.com?subject=Hello%20there') === 'mailto:hi@example.com?subject=Hello%20there');
check('a space in a path is encoded, not dropped', safeLink('https://example.com/a b') === 'https://example.com/a%20b');

// --- what does not -----------------------------------------------------------

for (const bad of [
  'javascript:alert(1)',
  'java\nscript:alert(1)',
  'java\tscript:alert(1)',
  'JavaScript:alert(1)',
  'vbscript:msgbox(1)',
  'data:text/html,<h1>hi</h1>',
  'file:///C:/Windows/System32/calc.exe',
  'ms-settings:privacy',
  'shell:startup',
  'mailto:',
  'mailto:not-an-address',
  'https://localhost/admin',
  'https://',
  '',
  '   ',
  'not an address',
]) {
  check(`refused: ${JSON.stringify(bad)}`, safeLink(bad) === null);
}

check('a very long address is refused', safeLink(`https://example.com/${'a'.repeat(2100)}`) === null);
check('nothing at all is refused', safeLink(undefined) === null && safeLink(null) === null);

console.log(failures ? `\n${failures} failed` : '\nAll good.');
process.exit(failures ? 1 : 0);
