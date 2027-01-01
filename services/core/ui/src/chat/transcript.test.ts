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

  it('shows an error event and stops running; an unknown type changes nothing', () => {
    const running = applyEvent(emptyTranscript, { type: 'user', id: ID, text: 'x' });
    const failed = applyEvent(running, { type: 'error', message: 'the tool crashed' });
    expect(failed.running).toBe(false);
    expect(failed.entries[1]).toEqual({ kind: 'error', message: 'the tool crashed' });
    expect(applyEvent(running, { type: 'something-new' })).toBe(running);
    expect(applyEvent(running, { type: 'proposal', text: 'later kinds' })).toBe(running);
  });
});
