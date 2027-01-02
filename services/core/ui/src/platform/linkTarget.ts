// What a link in a document opens (Document UI Improvement REQ-07): a web or mail address in a new tab, a document of the
// library on the same page, and nothing else.
import { resolveLibraryRef } from './images';

export type LinkTarget = { kind: 'web'; href: string } | { kind: 'document'; ref: string } | { kind: 'refused' };

/** The schemes that leave Vertair. */
const WEB = new Set(['http', 'https', 'mailto']);

/**
 * What the link `address` in the document `docRef` (`git/<repo>/<path>`) opens. The tests run in this order: a control
 * character or a space at the start refuses; a scheme, in any case, is web for `http`, `https` and `mailto` and refused for
 * any other; `//` or `#` at the start, or a backslash anywhere, refuses; anything else is a path in the document's repository, relative
 * to its folder or, with a leading `/`, to the root of the repository. A part behind `#` or `?` is dropped from a path.
 */
export function linkTarget(address: string, docRef: string | null): LinkTarget {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(address) || /^\s/.test(address)) return { kind: 'refused' };
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(address);
  if (scheme !== null) return WEB.has(scheme[1].toLowerCase()) ? { kind: 'web', href: address } : { kind: 'refused' };
  // A backslash anywhere counts, not only at the start: a browser reads it as `/`, so `..\\x` would leave the folder.
  if (/^(\/\/|#)/.test(address) || address.includes('\\')) return { kind: 'refused' };
  const ref = docRef === null ? null : resolveLibraryRef(address, docRef);
  return ref === null ? { kind: 'refused' } : { kind: 'document', ref };
}

/** The message of a refused link: the address as plain text, cut after 200 characters. */
export function refusedText(address: string): string {
  return `${cut(address)} is not a web address, a mail address or a document in the library, so it is not opened.`;
}

/** `text` cut after 200 characters. */
export function cut(text: string): string {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/**
 * Opens a web or mail address in a new tab, through a link element with `target="_blank"` and `rel="noopener noreferrer"`,
 * so the new page gets no `window.opener` and no referrer. `location` is never set.
 */
export function openWeb(href: string): void {
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
  }
}
