import { applyEvent, emptyTranscript } from './transcript';

const ID = '0f8e2c1a-4b5d-4e6f-8a9b-0c1d2e3f4a5b';

describe('the conversation', () => {
  it('shows the person\'s message from its user event, joins text chunks into one reply, and runs until the turn ends', () => {
    let t = applyEvent(emptyTranscript, { type: 'user', id: ID, text: 'hi' });
    expect(t.running).toBe(true);
    t = applyEvent(t, { type: 'text', text: 'Hel' });
    t = applyEvent(t, { type: 'text', text: 'lo' });
    expect(t.entries).toEqual([
      { kind: 'user', id: ID, text: 'hi' },
      { kind: 'assistant', text: 'Hello' },
    ]);
    expect(t.running).toBe(true);
    t = applyEvent(t, { type: 'turn_end' });
    expect(t.running).toBe(false);
    expect(t.entries[2]).toEqual({ kind: 'turn-end', interrupted: false });
  });

  it('starts a new reply after the next message, and after a tool use, and marks an interrupted turn', () => {
    let t = applyEvent(emptyTranscript, { type: 'text', text: 'a' });
    t = applyEvent(t, { type: 'tool_use', name: 'read', input: '{}' });
    t = applyEvent(t, { type: 'text', text: 'b' });
    t = applyEvent(t, { type: 'user', id: ID, text: 'next' });
    t = applyEvent(t, { type: 'text', text: 'c' });
    expect(t.entries.map((e) => e.kind)).toEqual(['assistant', 'tool', 'assistant', 'user', 'assistant']);
    t = applyEvent(t, { type: 'turn_end', reason: 'interrupted' });
    expect(t.entries[5]).toEqual({ kind: 'turn-end', interrupted: true });
  });

  it('runs on at the end of a turn while another message waits, and stops at the end of the last turn', () => {
    let t = applyEvent(emptyTranscript, { type: 'user', id: ID, text: 'first' });
    t = applyEvent(t, { type: 'user', id: ID, text: 'second' });
    t = applyEvent(t, { type: 'turn_end' });
    expect(t.running).toBe(true);
    t = applyEvent(t, { type: 'turn_end' });
    expect(t.running).toBe(false);
  });

  it('counts a failed turn once, and a chat that failed for good does not run although a message waits', () => {
    let t = applyEvent(emptyTranscript, { type: 'user', id: ID, text: 'first' });
    t = applyEvent(t, { type: 'user', id: ID, text: 'second' });
    t = applyEvent(t, { type: 'error', message: 'the turn ended with an error' });
    expect(t.running).toBe(false);
    t = applyEvent(t, { type: 'turn_end' });
    expect(t.running).toBe(true);
    t = applyEvent(t, { type: 'error', message: 'the agent tool exited unexpectedly' });
    expect(t.running).toBe(false);
  });

  it('shows an error event and stops running; an unknown type changes nothing', () => {
    const running = applyEvent(emptyTranscript, { type: 'user', id: ID, text: 'x' });
    const failed = applyEvent(running, { type: 'error', message: 'the tool crashed' });
    expect(failed.running).toBe(false);
    expect(failed.entries[1]).toEqual({ kind: 'error', message: 'the tool crashed' });
    expect(applyEvent(running, { type: 'something-new' })).toBe(running);
    expect(applyEvent(running, { type: 'proposal', text: 'later kinds' })).toBe(running);
  });
});

describe('the reference of the person\'s message (Chat on every page, REQ-07)', () => {
  const REFERENCE = { page: 'Tasks', address: '#/tasks?item=a2', open: { kind: 'work-item' as const, id: 'a2', title: 'Repair the search', type: 'task' } };

  it('keeps the reference of its user event, from the event\'s JSON text', () => {
    const t = applyEvent(emptyTranscript, { type: 'user', id: ID, text: 'hi', reference: JSON.stringify(REFERENCE) });
    expect(t.entries).toEqual([{ kind: 'user', id: ID, text: 'hi', reference: REFERENCE }]);
  });

  it('keeps a document\'s unsaved state, and no field beyond the reference\'s', () => {
    const doc = { page: 'Documents', address: '#/documents?ref=a', open: { kind: 'document', id: 'a', title: 'a.md', extra: 1 }, unsaved: true, html: '<b>' };
    const t = applyEvent(emptyTranscript, { type: 'user', id: ID, text: 'hi', reference: JSON.stringify(doc) });
    expect(t.entries[0]).toEqual({ kind: 'user', id: ID, text: 'hi', reference: { page: 'Documents', address: '#/documents?ref=a', open: { kind: 'document', id: 'a', title: 'a.md' }, unsaved: true } });
  });

  it.each([
    ['no reference', undefined],
    ['text that is not JSON', '{"page"'],
    ['an address outside Vertair', JSON.stringify({ page: 'Tasks', address: 'javascript:alert(1)' })],
    ['a reference without its page', JSON.stringify({ address: '#/tasks' })],
  ])('shows the message without a reference for %s', (_name, reference) => {
    const t = applyEvent(emptyTranscript, { type: 'user', id: ID, text: 'hi', reference });
    expect(t.entries).toEqual([{ kind: 'user', id: ID, text: 'hi' }]);
  });
});
