'use strict';

// Chat Panel REQ-17: the walk adapter, the stand-in for the agent on a
// disposable install that has no model (the walk of AC-11). Selected by
// configuration (VERTAIR_CHAT_ADAPTER=walk). It runs its tool (walk-tool.js)
// through the runner exactly as a real adapter runs its tool: as
// library-chat, through the launcher, one subprocess per turn. The tool calls
// Core with the session's token, as the real agent does, and calls no model.
//
// For each turn that starts, the adapter writes one line to the chat
// process's standard output:
//
//   chat-walk-turn {"sessionId":"<VERTAIR_CHAT_SESSION_ID>","text":"<the turn's whole text>"}
//
// The turn's whole text is the person's words and Vertair's last line
// (chat-process.js, REQ-08), as the tool receives it.
//
// The walk's driver reads these lines with `docker logs`, so no other line
// starts with LOG_PREFIX, and a log without one means no turn has started.
// This line is the one log that holds a message: the adapter runs only on a
// disposable install.
//
// The chat agent's instructions (REQ-10) are the tool's argument, at every
// turn, as a real agent's are; the tool does not act on them.

const path = require('node:path');
const { createTurnSession } = require('../turn-session');

const TOOL = path.join(__dirname, 'walk-tool.js');
const TYPES = new Set(['text', 'tool_use', 'turn_end', 'error']);
const LOG_PREFIX = 'chat-walk-turn ';

function create(runner, { instructions } = {}) {
  if (typeof instructions !== 'string' || !instructions.trim()) throw new Error('the chat agent\'s instructions are required');
  let sessionId = null;
  const session = createTurnSession({
    runner,
    tool: {
      command: process.execPath,
      begin() {},
      args: () => [TOOL, instructions],
      parser: () => (line) => {
        try {
          const event = JSON.parse(line);
          return event && TYPES.has(event.type) ? [event] : [];
        } catch {
          return [];
        }
      },
    },
  });

  return {
    ...session,
    start(cwd, env, resume) {
      session.start(cwd, env, resume);
      sessionId = (env && env.VERTAIR_CHAT_SESSION_ID) || null;
    },
    // The line is written once the turn has started: a send the session
    // refuses throws first and logs nothing.
    send(text) {
      session.send(text);
      process.stdout.write(`${LOG_PREFIX}${JSON.stringify({ sessionId, text })}\n`);
    },
  };
}

module.exports = { create, LOG_PREFIX };
