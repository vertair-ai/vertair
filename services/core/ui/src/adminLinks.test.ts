import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Act on a Work Item REQ-11: no part of the interface links to the admin. The shell's one link (`App.tsx`, UI Core Views REQ-03)
 * is the only source file that may hold the admin's address. Test files are left out, as several hold the address whole to
 * check that nothing asks for it.
 */

/** The admin's path prefix, spelled in two parts so that this file is no site of it either. */
const ADMIN = `/${['django', 'admin'].join('-')}/`;
/** The one source file that may hold it, relative to `src`. */
const SHELL = 'App.tsx';

// The string itself: jsdom's own `URL` class, which the test environment puts in place of Node's, is not a file URL to Node.
const SRC = dirname(fileURLToPath(import.meta.url));
const TEXT = /\.(?:ts|tsx|js|jsx|mjs|css|html|md|json)$/;
const TEST = /\.test\.(?:ts|tsx|js|jsx)$/;

/** Every source file under `dir` that is not a test, by its path relative to `src` with forward slashes. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    const name = relative(SRC, path).split(sep).join('/');
    return entry.isFile() && TEXT.test(name) && !TEST.test(name) ? [name] : [];
  });
}

/** The files of `files` that hold the admin's address and are neither the shell nor a test. */
export function adminSites(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([name, text]) => name !== SHELL && !TEST.test(name) && text.includes(ADMIN))
    .map(([name]) => name)
    .sort();
}

describe('REQ-11: no link to the admin', () => {
  const files = Object.fromEntries(sources(SRC).map((name) => [name, readFileSync(join(SRC, name), 'utf8')]));

  it('finds the address in no source file but the shell', () => {
    expect(adminSites(files)).toEqual([]);
  });

  it('reads the real sources: the shell, the modal and its two record components are among them, and the shell holds the address', () => {
    for (const name of [SHELL, 'components/WorkItemModal.tsx', 'components/ItemRecord.tsx', 'components/ItemChange.tsx']) expect(files).toHaveProperty([name]);
    expect(Object.keys(files).some((name) => TEST.test(name))).toBe(false);
    expect(files[SHELL]).toContain(ADMIN);
  });

  it('fails when the address is added to any other source file, and not when it is in a test file', () => {
    const link = `<a href="${ADMIN}workitems/workitem/">Edit</a>`;
    expect(adminSites({ ...files, 'components/WorkItemModal.tsx': `${files['components/WorkItemModal.tsx']}\n${link}` })).toEqual(['components/WorkItemModal.tsx']);
    expect(adminSites({ ...files, 'views/styles.css': `a[href^="${ADMIN}"] {}` })).toEqual(['views/styles.css']);
    expect(adminSites({ ...files, 'components/WorkItemModal.test.tsx': link, 'platform/api.test.ts': link })).toEqual([]);
  });
});
