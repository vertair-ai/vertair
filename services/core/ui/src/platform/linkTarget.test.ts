import { cut, linkTarget, refusedText } from './linkTarget';

const DOC = 'git/library/docs/a.md';

describe('linkTarget (Document UI Improvement REQ-07)', () => {
  test.each([
    ['https://example.org', { kind: 'web', href: 'https://example.org' }],
    ['HTTPS://x', { kind: 'web', href: 'HTTPS://x' }],
    ['http://localhost/#/overview', { kind: 'web', href: 'http://localhost/#/overview' }],
    ['mailto:someone@example.org', { kind: 'web', href: 'mailto:someone@example.org' }],
    ['MailTo:someone@example.org', { kind: 'web', href: 'MailTo:someone@example.org' }],
    ['b.md', { kind: 'document', ref: 'git/library/docs/b.md' }],
    ['/a/b.md', { kind: 'document', ref: 'git/library/a/b.md' }],
    ['b.md#part', { kind: 'document', ref: 'git/library/docs/b.md' }],
    ['b.md?x', { kind: 'document', ref: 'git/library/docs/b.md' }],
    ['../top.md', { kind: 'document', ref: 'git/library/top.md' }],
    ['sub/c%20d.md', { kind: 'document', ref: 'git/library/docs/sub/c d.md' }],
  ])('%s opens %o', (address, want) => {
    expect(linkTarget(address, DOC)).toEqual(want);
  });

  test.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' data:text/html,x',
    'data:text/html,x',
    'file:///etc/passwd',
    'vbscript:x',
    '//example.org',
    '#part',
    '..\\x',
    '\\\\host\\x',
    '../../../x.md',
    'java\nscript:alert(1)',
    'java\tscript:alert(1)',
    '\u0001https://example.org',
    ' https://example.org',
    'ftp://example.org',
    '',
  ])('%j is refused', (address) => {
    expect(linkTarget(address, DOC)).toEqual({ kind: 'refused' });
  });

  test('a path is refused when the document has no place in a repository', () => {
    expect(linkTarget('b.md', null)).toEqual({ kind: 'refused' });
    expect(linkTarget('b.md', 'artifact-id')).toEqual({ kind: 'refused' });
    // A web address needs no document.
    expect(linkTarget('https://x', null)).toEqual({ kind: 'web', href: 'https://x' });
  });

  test('the message of a refusal names the address, cut after 200 characters', () => {
    expect(refusedText('javascript:alert(1)')).toBe('javascript:alert(1) is not a web address, a mail address or a document in the library, so it is not opened.');
    const long = `data:${'x'.repeat(300)}`;
    expect(cut(long)).toBe(`${long.slice(0, 200)}…`);
    expect(refusedText(long).startsWith(`${long.slice(0, 200)}… is not`)).toBe(true);
  });
});
