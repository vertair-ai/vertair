'use strict';

// The walk adapter's tool (walk.js), a plain Node program that starts no
// agent and calls no address other than Core's. It reads the person's text
// on standard input, acts on its first line only, and writes one contract
// event per line on standard output. Vertair's last line (chat-process.js)
// and the instructions, its argument, change nothing it does:
//
//   read item <id>     GET /api/work-items/<id>
//   change item <id>   a harmless change of the item: POST
//                      /api/work-items/<id>/change with only the item's
//                      present updatedAt, which changes no field even where
//                      the change is allowed (the updatedAt is read first,
//                      with the same GET as `read item`)
//   anything else      the reply `heard`
//
// It calls Core at VERTAIR_CORE_URL with VERTAIR_LIBRARY_TOKEN as
// `Authorization: Bearer <token>`, as the real agent does. A reply to a call
// holds its status code and the first 300 characters of its body. Core not
// answering is a reply too, so the walk sees it; a missing URL or token is a
// misconfigured install, and the tool exits with status 78 (EX_CONFIG).

const fs = require('node:fs');

const BODY_CHARS = 300;

const write = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

const input = fs.readFileSync(0, 'utf8');
const first = input.split(/\r?\n/)[0].trim();
const base = (process.env.VERTAIR_CORE_URL || '').replace(/\/+$/, '');
const token = process.env.VERTAIR_LIBRARY_TOKEN || '';

async function call(method, route, body) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  return { status: response.status, text: await response.text() };
}

const reply = (method, route, answer) =>
  `${method} ${route}: ${answer.status}\n${answer.text.slice(0, BODY_CHARS)}`;

function updatedAt(answer) {
  if (answer.status !== 200) return null;
  try {
    const item = JSON.parse(answer.text);
    return item.updatedAt ?? item.updated_at ?? null;
  } catch {
    return null;
  }
}

async function main() {
  if (!base || !token) {
    process.stderr.write('walk-tool: VERTAIR_CORE_URL and VERTAIR_LIBRARY_TOKEN are required\n');
    process.exit(78);
  }
  const read = first.match(/^read item (\S+)$/);
  const change = first.match(/^change item (\S+)$/);
  if (!read && !change) {
    write({ type: 'text', text: 'heard' });
    write({ type: 'turn_end' });
    return;
  }
  const id = (read || change)[1];
  const itemRoute = `/api/work-items/${encodeURIComponent(id)}`;
  write({ type: 'tool_use', name: read ? 'read item' : 'change item', input: { id } });
  try {
    const item = await call('GET', itemRoute);
    if (read) {
      write({ type: 'text', text: reply('GET', itemRoute, item) });
    } else {
      const route = `${itemRoute}/change`;
      const answer = await call('POST', route, { updatedAt: updatedAt(item) });
      write({ type: 'text', text: reply('POST', route, answer) });
    }
  } catch (err) {
    write({ type: 'text', text: `Core did not answer: ${err.cause?.code || err.message}` });
  }
  write({ type: 'turn_end' });
}

main();
