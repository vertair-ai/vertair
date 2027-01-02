'use strict';

// Path patterns of vertair-test-suites.json (REQ-01), checked and matched
// segment by segment. No regular expression is built from a pattern's text.

const FORBIDDEN = ['\\', '!', '[', ']', '{', '}', '?'];

// null for a valid pattern, otherwise REQ-02's <rule> text.
function patternError(pattern) {
  if (pattern === '') return 'it is empty';
  if (pattern.startsWith('/')) return 'it starts with /';
  for (const ch of pattern) {
    if (FORBIDDEN.includes(ch)) return `it contains ${ch}`;
  }
  const body = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern;
  const segments = body.split('/');
  if (segments.some((s) => s === '')) return 'it has an empty segment';
  if (segments.some((s) => s === '.' || s === '..')) return 'it has a . or .. segment';
  if (segments.some((s) => s !== '**' && s.includes('**'))) return '** must be a whole segment';
  return null;
}

// `*` within one segment: any characters, none included, never `/`.
function matchSegment(pattern, text) {
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === text;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (text.length < first.length + last.length) return false;
  if (!text.startsWith(first) || !text.endsWith(last)) return false;
  let pos = first.length;
  const end = text.length - last.length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const at = text.indexOf(parts[i], pos);
    if (at === -1 || at + parts[i].length > end) return false;
    pos = at + parts[i].length;
  }
  return true;
}

function matchSegments(pat, pi, segs, si) {
  if (pi === pat.length) return si === segs.length;
  if (pat[pi] === '**') {
    for (let k = si; k <= segs.length; k += 1) {
      if (matchSegments(pat, pi + 1, segs, k)) return true;
    }
    return false;
  }
  if (si === segs.length) return false;
  if (!matchSegment(pat[pi], segs[si])) return false;
  return matchSegments(pat, pi + 1, segs, si + 1);
}

// true when a valid pattern matches the whole path, case-sensitively.
function matchPattern(pattern, path) {
  if (typeof pattern !== 'string' || typeof path !== 'string') return false;
  if (patternError(pattern) !== null) return false;
  const full = pattern.endsWith('/') ? `${pattern}**` : pattern;
  return matchSegments(full.split('/'), 0, path.split('/'), 0);
}

module.exports = { patternError, matchPattern };
