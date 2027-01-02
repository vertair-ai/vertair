import { act, renderHook } from '@testing-library/react';
import { useDocument } from './useDocument';

const doc = (name: string) => ({ name, path: `/x/${name}`, text: `# ${name}` });

test('closing the only tab leaves no tab and no active tab', () => {
  const { result } = renderHook(() => useDocument());
  act(() => result.current.openUntitled());
  act(() => result.current.close(result.current.activeId!));
  expect(result.current.tabs).toEqual([]);
  expect(result.current.activeId).toBeNull();
  expect(result.current.meta).toBeNull();
  expect(result.current.dirtyIds()).toEqual([]);
});

test('closing one of several activates a neighbour', () => {
  const { result } = renderHook(() => useDocument());
  act(() => result.current.open(doc('a.md')));
  act(() => result.current.open(doc('b.md')));
  act(() => result.current.open(doc('c.md')));
  act(() => result.current.close(result.current.tabs[2].id));
  expect(result.current.tabs.map((t) => t.name)).toEqual(['a.md', 'b.md']);
  expect(result.current.meta?.name).toBe('b.md');
});

test('the untitled counter restarts once every tab is closed', () => {
  const { result } = renderHook(() => useDocument());
  act(() => result.current.openUntitled());
  act(() => result.current.openUntitled());
  expect(result.current.tabs.map((t) => t.name)).toEqual(['Untitled.md', 'Untitled 2.md']);
  act(() => result.current.close(result.current.tabs[0].id));
  act(() => result.current.close(result.current.tabs[0].id));
  act(() => result.current.openUntitled());
  expect(result.current.tabs.map((t) => t.name)).toEqual(['Untitled.md']);
});

test('a dirty untitled tab is reported by dirtyIds until closed', () => {
  const { result } = renderHook(() => useDocument());
  act(() => result.current.openUntitled());
  act(() => result.current.edited(result.current.activeId!, { text: 'hi', canUndo: true, canRedo: false }));
  expect(result.current.dirtyIds()).toHaveLength(1);
});

const edit = (r: { current: ReturnType<typeof useDocument> }, text: string) =>
  act(() => r.current.edited(r.current.activeId!, { text, canUndo: true, canRedo: false }));

test('an untouched file is written back byte for byte, whatever its line endings', () => {
  const { result } = renderHook(() => useDocument());
  const mixed = '# A\r\nline\nlone\rend\r\n';
  act(() => result.current.open({ name: 'm.md', path: '/x/m.md', text: mixed }));
  expect(result.current.dirty).toBe(false);
  expect(result.current.peek(result.current.activeId!)?.text).toBe(mixed);
});

test('an edited CRLF file is written with CRLF throughout', () => {
  const { result } = renderHook(() => useDocument());
  act(() => result.current.open({ name: 'c.md', path: '/x/c.md', text: '# A\r\nline\r\n' }));
  expect(result.current.text).toBe('# A\nline\n');
  edit(result, '# A\nline\nmore\n');
  expect(result.current.dirty).toBe(true);
  expect(result.current.peek(result.current.activeId!)?.text).toBe('# A\r\nline\r\nmore\r\n');
});

test('saving records the written text as the clean state', () => {
  const { result } = renderHook(() => useDocument());
  act(() => result.current.openUntitled());
  edit(result, 'x\ny');
  const id = result.current.activeId!;
  act(() => result.current.saved(id, { name: 'n.md', path: '/x/n.md' }, 'x\ny'));
  expect(result.current.dirty).toBe(false);
  edit(result, 'x\ny\nz');
  expect(result.current.dirty).toBe(true);
});

describe('reloaded', () => {
  const opened = (r: { current: ReturnType<typeof useDocument> }, text: string) =>
    act(() => r.current.open({ name: 'r.md', path: 'git/library/r.md', etag: '"v1"', text }));

  test('a session is clean after a reload once the editor has the new text, and unsaved after an undo', () => {
    const { result } = renderHook(() => useDocument());
    opened(result, 'old\n');
    const id = result.current.activeId!;
    act(() => result.current.reloaded(id, { name: 'r.md', path: 'git/library/r.md', etag: '"v2"' }, 'new\n'));
    // The editor reports its new text by itself, as after typing.
    edit(result, 'new\n');
    expect(result.current.dirty).toBe(false);
    expect(result.current.meta?.etag).toBe('"v2"');
    expect(result.current.peek(id)).toEqual({ meta: { name: 'r.md', path: 'git/library/r.md', etag: '"v2"' }, text: 'new\n', dirty: false });
    // One undo: the earlier text is back, unsaved against the new version, and a save writes it under the new mark.
    edit(result, 'old\n');
    expect(result.current.dirty).toBe(true);
    expect(result.current.peek(id)).toEqual({ meta: { name: 'r.md', path: 'git/library/r.md', etag: '"v2"' }, text: 'old\n', dirty: true });
  });

  test('a reload discards unsaved changes: clean once the editor holds the file as read', () => {
    const { result } = renderHook(() => useDocument());
    opened(result, 'old\n');
    edit(result, 'old, edited\n');
    expect(result.current.dirty).toBe(true);
    act(() => result.current.reloaded(result.current.activeId!, { name: 'r.md', path: 'git/library/r.md', etag: '"v2"' }, 'new\n'));
    edit(result, 'new\n');
    expect(result.current.dirty).toBe(false);
  });

  test('a CRLF file read again is clean against the editor form and written back byte for byte', () => {
    const { result } = renderHook(() => useDocument());
    opened(result, 'a\r\n');
    const id = result.current.activeId!;
    act(() => result.current.reloaded(id, { name: 'r.md', path: 'git/library/r.md', etag: '"v2"' }, 'a\r\nb\r\n'));
    edit(result, 'a\nb\n');
    expect(result.current.dirty).toBe(false);
    expect(result.current.peek(id)?.text).toBe('a\r\nb\r\n');
  });

  test('only the record changes: the text waits for the editor, other tabs are untouched', () => {
    const { result } = renderHook(() => useDocument());
    act(() => result.current.open(doc('other.md')));
    const other = result.current.activeId!;
    opened(result, 'old\n');
    const id = result.current.activeId!;
    act(() => result.current.reloaded(id, { name: 'r.md', path: 'git/library/r.md', etag: '"v2"' }, 'new\n'));
    expect(result.current.text).toBe('old\n');
    expect(result.current.activeId).toBe(id);
    expect(result.current.peek(other)).toEqual({ meta: { name: 'other.md', path: '/x/other.md', etag: undefined }, text: '# other.md', dirty: false });
  });
});
