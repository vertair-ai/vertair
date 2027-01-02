import { configure, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { mockApi, openDocument, renderApp, EMPTY_DOCUMENTS_BY_STATUS } from '../testing/mockApi';
import { caretAt, type as typeText } from '../testing/editor';
import type { DocumentsByStatusList } from '../platform/documentsByStatus';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });
// The first render of the whole page can take longer than a second when the machine is busy.
configure({ asyncUtilTimeout: 5000 });

const read = (...path: string[]) => readFileSync(join(__dirname, '..', ...path), 'utf8');
const tokens = read('styles', 'score-tokens.css');
const theme = read('styles', 'theme.css');
const sidebarSource = read('components', 'CommentsSidebar.tsx');

const OPEN = 'git/library/docs/a.md';
const OTHER = 'git/library/docs/b.md';
const LIST: DocumentsByStatusList = {
  ...EMPTY_DOCUMENTS_BY_STATUS,
  groups: EMPTY_DOCUMENTS_BY_STATUS.groups.map((g) =>
    g.status === 'Draft'
      ? {
          ...g,
          documents: [
            { id: 'a1', ref: OPEN, title: 'Doc A', type: 'Feature Specification', prdTitle: null },
            { id: 'b1', ref: OTHER, title: 'Doc B', type: 'Feature Specification', prdTitle: null },
          ],
        }
      : g,
  ),
};
const files = { [OPEN]: 'Alpha\n', [OTHER]: 'Beta\n' };
const OPEN_LOOK = ['bg-surface-sunken', 'font-semibold', 'shadow-[inset_2px_0_0_var(--primary)]'];

describe('the row of the open document (REQ-12)', () => {
  test('"By status": only the open row is current, with the sunken surface, the bar and a stronger weight; another row only changes its surface under the pointer', async () => {
    mockApi({ files, documentsByStatus: LIST });
    renderApp(`#/documents?ref=${encodeURIComponent(OPEN)}`);
    const list = await screen.findByRole('navigation', { name: 'Documents by status' });
    const open = await within(list).findByRole('button', { name: 'Doc A' });
    const other = within(list).getByRole('button', { name: 'Doc B' });
    await vi.waitFor(() => expect(open).toHaveAttribute('aria-current', 'true'));
    expect(within(list).getAllByRole('button').filter((b) => b.hasAttribute('aria-current'))).toEqual([open]);
    expect(open).toHaveClass(...OPEN_LOOK);
    expect(open.className).not.toMatch(/hover:/);
    expect(other).toHaveClass('bg-transparent', 'hover:bg-surface');
    expect(other.className).not.toMatch(/sunken|shadow-|font-semibold/);
  });

  test('"Folders": only the open file row is current, and it has the same look', async () => {
    mockApi({ files });
    renderApp(`#/documents?list=folders&ref=${encodeURIComponent(OPEN)}`);
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    const open = await within(tree).findByRole('button', { name: /a\.md/ });
    const other = within(tree).getByRole('button', { name: /b\.md/ });
    await vi.waitFor(() => expect(open).toHaveAttribute('aria-current'));
    // Folder rows carry aria-expanded; the file rows are the rest.
    const fileRows = within(tree).getAllByRole('button').filter((b) => !b.hasAttribute('aria-expanded'));
    expect(fileRows.filter((b) => b.hasAttribute('aria-current'))).toEqual([open]);
    expect(open).toHaveClass(...OPEN_LOOK);
    expect(open.className).not.toMatch(/hover:/);
    expect(other).toHaveClass('bg-transparent', 'hover:bg-surface');
    expect(other.className).not.toMatch(/sunken|shadow-|font-semibold/);
  });
});

describe('the Comments button (REQ-12)', () => {
  test('has the look of the chosen list button while the comments are open, and aria-pressed follows', async () => {
    const { user } = await openDocument('Alpha\n');
    const comments = screen.getByRole('button', { name: 'Comments' });
    expect(comments).toHaveAttribute('aria-pressed', 'false');
    expect(comments).toHaveClass('bg-transparent');
    await user.click(comments);
    expect(comments).toHaveAttribute('aria-pressed', 'true');
    const chosen = screen.getByRole('button', { name: 'By status' });
    expect(chosen).toHaveAttribute('aria-pressed', 'true');
    for (const c of ['border-foreground', 'bg-foreground', 'text-background']) {
      expect(comments).toHaveClass(c);
      expect(chosen).toHaveClass(c);
    }
    await user.click(comments);
    expect(comments).toHaveAttribute('aria-pressed', 'false');
    expect(comments).not.toHaveClass('bg-foreground');
  });
});

describe('the error banner (REQ-12)', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function failingSave() {
    const opened = await openDocument('Mine\n');
    opened.api.on((req) => (req.method === 'PUT' ? { status: 500, body: { error: 'no room' } } : undefined));
    caretAt('Mine');
    typeText('!');
    return opened;
  }

  test('"Close message" removes it and puts the focus in the text; a later error shows it again', async () => {
    const { user } = await failingSave();
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('no room');
    await user.click(within(alert).getByRole('button', { name: 'Close message' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByTestId('editor')).toContainElement(document.activeElement as HTMLElement);

    await user.click(screen.getByRole('button', { name: 'Save document' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no room');
  });

  test('the close button works with the keyboard', async () => {
    const { user } = await failingSave();
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    const close = within(await screen.findByRole('alert')).getByRole('button', { name: 'Close message' });
    close.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('with no document open the focus stays in the area of the message', async () => {
    mockApi({ files }).on((req) => (req.path.includes('a.md') ? { status: 500, body: { error: 'no answer' } } : undefined));
    const user = renderApp(`#/documents?ref=${encodeURIComponent(OPEN)}`);
    const alert = await screen.findByRole('alert');
    const area = alert.parentElement;
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    await user.click(within(alert).getByRole('button', { name: 'Close message' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(area);
  });

  test('on a touch screen the focus goes to the title, so no keyboard opens', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));
    const { user } = await failingSave();
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    const alert = await screen.findByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Close message' }));
    expect(screen.queryByRole('alert')).toBeNull();
    const title = screen.getByRole('heading', { level: 1 });
    expect(title).toHaveAttribute('tabindex', '-1');
    expect(document.activeElement).toBe(title);
  });
});

/* --- Contrast of the comments panel's labels, from the theme's own values (check 12.1). --- */

type Rgb = [number, number, number];

/** The custom properties of the block whose selector is exactly `selector`. */
function block(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no block ${selector}`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

const hex = (h: string): Rgb => {
  const m = /^#([0-9a-f]{6})$/i.exec(h);
  if (m === null) throw new Error(`not a colour: ${h}`);
  return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) as Rgb;
};

/** Resolves a theme name to a colour, following `var()` and the theme's translucent `color-mix()`, laid over `backdrop`. */
function colour(name: string, vars: Record<string, string>, backdrop?: Rgb): Rgb {
  const value = vars[name];
  if (value === undefined) throw new Error(`no value for ${name}`);
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  if (ref !== null) return colour(ref[1], vars, backdrop);
  const mix = /^color-mix\(in srgb, var\((--[\w-]+)\) (\d+)%, transparent\)$/.exec(value);
  if (mix !== null) {
    if (backdrop === undefined) throw new Error(`${name} is translucent and needs a backdrop`);
    const c = colour(mix[1], vars);
    const a = Number(mix[2]) / 100;
    return c.map((v, i) => v * a + backdrop[i] * (1 - a)) as Rgb;
  }
  return hex(value);
}

const luminance = (c: Rgb) =>
  c
    .map((v) => v / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('the labels of the comments panel reach 4.5 to 1 in both modes (REQ-12)', () => {
  const themeVars = block(theme, ':root, [data-theme="light"], [data-theme="dark"]');
  const light = block(tokens, ':root, [data-theme="light"]');
  const modes = { light: { ...light, ...themeVars }, dark: { ...light, ...block(tokens, '[data-theme="dark"]'), ...themeVars } };
  // [label, text colour, surface]. The panel lies on the page's background.
  const labels: [string, string, string][] = [
    ['"Resolved"', '--foreground', '--surface-sunken'],
    ['"Open"', '--accent-foreground', '--accent'],
    ['time and author', '--muted-foreground', '--background'],
    ['time in a row under the pointer', '--muted-foreground', '--surface'],
  ];
  for (const [mode, vars] of Object.entries(modes)) {
    const page = colour('--background', vars);
    for (const [label, text, surface] of labels) {
      test(`${label} in ${mode} mode`, () => {
        const bg = colour(surface, vars, page);
        expect(contrast(colour(text, vars, bg), bg)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  test('"Resolved" is drawn in the normal text colour on the sunken surface, with a border', () => {
    expect(sidebarSource).toContain("'border border-solid border-border bg-surface-sunken text-foreground'");
  });
});
