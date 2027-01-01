import { fireEvent, render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MarkdownView } from './MarkdownView';

const DECISION = [
  '### Decision 1: Which store?',
  '**Background:** Two stores exist.',
  '**Premises:** one line `choice`',
  '',
  '| # | What happens | Example | Cost |',
  '|---|---|---|---|',
  '| 1 | Keep it | a \\| b | none |',
  '| 2 | Need more info | — | — |',
  '',
  '**My pick:** 1. Least mechanism.',
  '**Where this comes from:** `x.py:1` — a reference',
].join('\n');

const content = (c: HTMLElement) => c.querySelector('.cm-content') as HTMLElement;

describe('MarkdownView', () => {
  test('shows the heading, the table and the closing lines in order, as rendered text', () => {
    const { container } = render(<MarkdownView text={DECISION} />);
    const shown = content(container).textContent ?? '';
    const at = ['Which store?', 'Background:', 'Premises:', 'Keep it', 'My pick:', 'Where this comes from:'].map((s) => shown.indexOf(s));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(shown).not.toContain('###');
    // jsdom has no layout, so only the first lines of a long text are in CodeMirror's viewport and styled; the rest is checked for order only.
    expect(shown.slice(0, shown.indexOf('Keep it'))).not.toContain('**');
  });

  test('a table shows as a plain table with its cells, escaped pipe included', () => {
    const { container } = render(<MarkdownView text={DECISION} />);
    const table = container.querySelector('table.cm-table') as HTMLTableElement;
    expect(table).not.toBeNull();
    expect(Array.from(table.querySelectorAll('th')).map((c) => c.textContent)).toEqual(['#', 'What happens', 'Example', 'Cost']);
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(table.textContent).toContain('a | b');
    expect(container.querySelector('.cm-table-editable')).toBeNull();
  });

  test('the view is not editable and typing in it changes nothing', () => {
    const { container } = render(<MarkdownView text="Hello **world**" />);
    const c = content(container);
    expect(c.getAttribute('contenteditable')).toBe('false');
    const before = c.textContent;
    fireEvent.keyDown(c, { key: 'a' });
    fireEvent(c, new InputEvent('beforeinput', { data: 'x', inputType: 'insertText', bubbles: true, cancelable: true }));
    fireEvent.paste(c, { clipboardData: { getData: () => 'pasted' } });
    expect(c.textContent).toBe(before);
    expect(c.textContent).not.toContain('pasted');
  });

  test('Markdown source is not revealed, with no caret to reveal it', () => {
    const { container } = render(<MarkdownView text={'a **b** c\nnext'} />);
    const c = content(container);
    fireEvent.mouseDown(c);
    fireEvent.click(c);
    expect(c.textContent).toContain('a b c');
    expect(c.textContent).not.toContain('**b**');
  });

  test('a script element shows as characters and creates no element', () => {
    const { container } = render(<MarkdownView text={'before <script>alert(1)</script> after'} />);
    expect(container.querySelector('script')).toBeNull();
    expect(content(container).textContent).toContain('<script>alert(1)</script>');
  });

  test('an image or anchor tag in the text shows as characters too', () => {
    const { container } = render(<MarkdownView text={'<img src=x onerror=alert(1)> <a href="javascript:alert(1)">z</a>'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(content(container).textContent).toContain('<img src=x onerror=alert(1)>');
  });

  test('an insertion tag shows as characters too, with no insertion mark, in text and in a table', () => {
    const { container } = render(<MarkdownView text={'a <ins>b</ins> c\n\n| x |\n|---|\n| <ins>y</ins> |\n'} />);
    expect(content(container).textContent).toContain('a <ins>b</ins> c');
    expect(content(container).textContent).toContain('<ins>y</ins>');
    expect(container.querySelector('.cm-ins, ins')).toBeNull();
  });

  test('a press on a task box changes nothing', () => {
    const { container } = render(<MarkdownView text={'- [ ] a\n- [x] b'} />);
    const c = content(container);
    const before = c.textContent;
    const boxes = Array.from(c.querySelectorAll('.cm-task-box'));
    expect(boxes).toHaveLength(2);
    for (const b of boxes) b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(c.textContent).toBe(before);
    expect(Array.from(c.querySelectorAll('.cm-task-box')).map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'true']);
  });

  test('new text replaces the old text', () => {
    const { container, rerender } = render(<MarkdownView text="first" />);
    rerender(<MarkdownView text="second" />);
    expect(content(container).textContent).toBe('second');
    expect(container.querySelectorAll('.cm-editor')).toHaveLength(1);
  });

  test('empty text shows nothing, not the editor placeholder', () => {
    const { container } = render(<MarkdownView text="" />);
    expect(container.textContent).toBe('');
  });

  test('unmounting removes the editor', () => {
    const { container, unmount } = render(<MarkdownView text="x" />);
    expect(container.querySelector('.cm-editor')).not.toBeNull();
    unmount();
    expect(document.querySelector('.cm-editor')).toBeNull();
  });

  test('no second Markdown renderer is a dependency', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    const added = names.filter((n) => /markdown-it|marked|remark|react-markdown|showdown|micromark|mdast|rehype|dompurify/.test(n));
    expect(added).toEqual([]);
    expect(pkg.dependencies['@codemirror/lang-markdown']).toBeDefined();
  });

  describe('links', () => {
    const anchor = (text: string, links = true) => {
      const { container } = render(<MarkdownView text={text} links={links} />);
      return content(container).querySelector('.cm-link') as HTMLElement;
    };

    test('a web page of another origin is a real link that opens in a new tab', () => {
      const a = anchor('See [the plan](https://plan.example.org/x?y=1) now');
      expect(a.tagName).toBe('A');
      expect(a).toHaveClass('cm-link');
      expect(a.textContent).toBe('the plan');
      expect(a.getAttribute('href')).toBe('https://plan.example.org/x?y=1');
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    });

    test('an address in angle brackets is judged without them', () => {
      const a = anchor('[x](<https://plan.example.org/a>)');
      expect(a.getAttribute('href')).toBe('https://plan.example.org/a');
    });

    test.each([
      ['a page of this origin', `${window.location.origin}/elsewhere`, `${window.location.origin}/elsewhere`],
      ['a view of this interface', '#/tasks?item=a1', new URL('#/tasks?item=a1', window.location.href).href],
    ])('%s opens in the same tab', (_, address, href) => {
      const a = anchor(`[x](${address})`);
      expect(a.tagName).toBe('A');
      expect(a.getAttribute('href')).toBe(href);
      expect(a.hasAttribute('target')).toBe(false);
    });

    test('an email address is a real link', () => {
      const a = anchor('[mail](mailto:someone@example.org)');
      expect(a.tagName).toBe('A');
      expect(a.getAttribute('href')).toBe('mailto:someone@example.org');
      expect(a.hasAttribute('target')).toBe(false);
    });

    test.each([['javascript:alert(1)'], ['JaVaScRiPt:alert(1)'], ['data:text/html,hi'], ['docs/page.md'], ['java\tscript:alert(1)'], ['<java\tscript:alert(1)>'], ['<javascript:alert(1)>']])(
      '%s stays text, with no address to follow',
      (address) => {
        const { container } = render(<MarkdownView text={`[x](${address})`} links />);
        const c = content(container);
        expect(c.textContent).toContain('x');
        expect(c.querySelector('a')).toBeNull();
        expect(c.querySelector('[href]')).toBeNull();
      },
    );

    test.each([
      ['a backslash escape', '[x](https://e.x/a\\_b)', 'https://e.x/a_b'],
      ['a named character reference', '[x](https://e.x/?a=1&amp;b=2)', 'https://e.x/?a=1&b=2'],
      ['a decimal character reference', '[x](https://e.x/?a=1&#38;b=2)', 'https://e.x/?a=1&b=2'],
      ['a hexadecimal character reference', '[x](https://e.x/?a=1&#x26;b=2)', 'https://e.x/?a=1&b=2'],
    ])('an address with %s is decoded before it is judged', (_, text, href) => {
      const a = anchor(text);
      expect(a.tagName).toBe('A');
      expect(a.getAttribute('href')).toBe(href);
    });

    test.each([['&section;'], ['&copyright;'], ['&notit;']])('%s, a name that HTML does not define, stays as it is in the address', (name) => {
      const a = anchor(`[x](https://e.x/?a=1${name})`);
      expect(a.tagName).toBe('A');
      expect(a.getAttribute('href')).toBe(`https://e.x/?a=1${name}`);
    });

    test.each([
      ['&semi;', 'https://e.x/?a=1;'],
      ['&amp;', 'https://e.x/?a=1&'],
      ['&sect;', 'https://e.x/?a=1%C2%A7'],
      ['&copy;', 'https://e.x/?a=1%C2%A9'],
    ])('%s, a name that HTML defines, still becomes its character in the address', (name, href) => {
      const a = anchor(`[x](https://e.x/?a=1${name})`);
      expect(a.tagName).toBe('A');
      expect(a.getAttribute('href')).toBe(href);
    });

    test('an escaped ampersand is not read as a character reference', () => {
      const a = anchor('[x](https://e.x/?q=\\&amp;)');
      expect(a.getAttribute('href')).toBe('https://e.x/?q=&amp;');
    });

    test.each([['javascript&colon;alert(1)'], ['javascript&#58;alert(1)'], ['java\\script:alert(1)']])('%s is judged decoded and stays text', (address) => {
      const { container } = render(<MarkdownView text={`[x](${address})`} links />);
      expect(content(container).querySelector('a')).toBeNull();
      expect(content(container).querySelector('[href]')).toBeNull();
    });

    describe('in a table cell', () => {
      const TABLE = '| a | b |\n|---|---|\n| see [the plan](https://plan.example.org/x) now | `[c](https://code.example.org/)` |\n';
      const table = (text: string, links = true) => {
        const { container } = render(<MarkdownView text={text} links={links} />);
        return content(container).querySelector('table.cm-table') as HTMLTableElement;
      };

      test('a link is a real link and the rest of the cell is text', () => {
        const t = table(TABLE);
        const links = t.querySelectorAll('a');
        expect(links).toHaveLength(1);
        expect(links[0].textContent).toBe('the plan');
        expect(links[0].getAttribute('href')).toBe('https://plan.example.org/x');
        expect(links[0].getAttribute('target')).toBe('_blank');
        expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
        const cells = Array.from(t.querySelectorAll('td')).map((c) => c.textContent);
        expect(cells).toEqual(['see the plan now', '`[c](https://code.example.org/)`']);
      });

      test('without the setting a cell has no link', () => {
        const t = table(TABLE, false);
        expect(t.querySelector('a')).toBeNull();
        expect(t.querySelector('td')?.textContent).toBe('see [the plan](https://plan.example.org/x) now');
      });

      test.each([['javascript:alert(1)'], ['javascript&colon;alert(1)']])('%s in a cell stays its source text', (address) => {
        const t = table(`| a |\n|---|\n| [x](${address}) |\n`);
        expect(t.querySelector('a, [href]')).toBeNull();
        expect(t.querySelector('td')?.textContent).toBe(`[x](${address})`);
      });

      test('an escaped pipe in a cell with a link shows as a pipe', () => {
        const t = table('| a |\n|---|\n| x \\| [y](https://e.x/) \\| z |\n');
        expect(t.querySelector('td')?.textContent).toBe('x | y | z');
        expect(t.querySelector('a')?.getAttribute('href')).toBe('https://e.x/');
      });
    });

    test('Enter on a link in a list line is not cancelled and changes nothing', () => {
      const { container } = render(<MarkdownView text={'- see [the plan](https://plan.example.org/x)\n- next'} links />);
      const c = content(container);
      const before = c.textContent;
      const a = c.querySelector('a') as HTMLAnchorElement;
      a.focus();
      expect(fireEvent.keyDown(a, { key: 'Enter', code: 'Enter', keyCode: 13 })).toBe(true);
      fireEvent.keyDown(a, { key: 'Backspace', code: 'Backspace', keyCode: 8 });
      expect(c.textContent).toBe(before);
      expect(c.querySelectorAll('.cm-line')).toHaveLength(2);
    });

    test('without the setting no link is a real one', () => {
      const { container } = render(<MarkdownView text={'[x](https://plan.example.org/) and [y](#/tasks)'} />);
      const c = content(container);
      expect(c.querySelectorAll('.cm-link')).toHaveLength(2);
      expect(c.querySelector('a')).toBeNull();
    });
  });
});
