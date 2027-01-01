import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DOCUMENT_TYPES, STATUSES, TERM_DEFINITIONS, WORK_ITEM_TYPES } from './definitions';

/**
 * Completeness of the lookup's definitions (Ontology View REQ-08): every name Core and the built-in profile give has a
 * text for a person to read. The tests read the repository's own files, so a type, a status, a document type or a term
 * added there without a definition here fails.
 */

// Vitest runs from services/core/ui.
const repo = (path: string) => readFileSync(resolve(process.cwd(), '../../..', path), 'utf8');

/** A Python module's string constant, `NAME = 'value'`. */
function constant(source: string, name: string): string | undefined {
  return new RegExp(`^${name}\\s*=\\s*['"]([^'"]+)['"]`, 'm').exec(source)?.[1];
}

/** The text inside a Python literal `NAME = (...)` or `NAME = [...]`, up to its matching bracket. */
function literalBody(source: string, name: string): string {
  const m = new RegExp(`^${name}\\s*=\\s*([([])`, 'm').exec(source);
  if (m === null) throw new Error(`no ${name} in the file`);
  let depth = 0;
  for (let i = m.index + m[0].length - 1; i < source.length; i++) {
    if (source[i] === '(' || source[i] === '[') depth++;
    else if (source[i] === ')' || source[i] === ']') depth--;
    if (depth === 0) return source.slice(m.index + m[0].length, i);
  }
  throw new Error(`${name} is not closed`);
}

describe('the definitions cover what Core names', () => {
  it('has a definition for each work item type, each minimum status and each seeded document type', () => {
    const newItem = repo('services/core/library/new_work_item.py');
    const choices = repo('services/core/library/work_item_choices.py');
    const types = literalBody(newItem, 'TYPES')
      .split(',')
      .map((n) => n.trim())
      .filter((n) => n !== '')
      .map((n) => constant(newItem, n) ?? constant(choices, n) ?? n.replace(/^['"]|['"]$/g, ''));
    const statuses = [...literalBody(repo('services/core/workitems/status_vocabulary.py'), 'MINIMUM_STATUSES').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    // 0003's rows are tuples whose first string is the name; 0006's are the names themselves.
    const seed3 = [...literalBody(repo('services/core/artifacts/migrations/0003_seed_document_types.py'), 'SEED').matchAll(/\(\s*'([^']+)'/g)].map((m) => m[1]);
    const seed6 = [...literalBody(repo('services/core/artifacts/migrations/0006_seed_more_document_types.py'), 'SEED').matchAll(/'([^']+)'/g)].map((m) => m[1]);

    expect(types.length).toBeGreaterThanOrEqual(3);
    expect(statuses).toHaveLength(10);
    expect(seed3.length).toBeGreaterThanOrEqual(5);
    expect(seed6.length).toBeGreaterThanOrEqual(5);

    const defined = (list: { name: string; definition: string }[], name: string) => list.some((d) => d.name === name && d.definition.trim() !== '');
    for (const t of types) expect(defined(WORK_ITEM_TYPES, t), `work item type ${t}`).toBe(true);
    for (const s of statuses) expect(defined(STATUSES, s), `status ${s}`).toBe(true);
    for (const d of [...seed3, ...seed6]) expect(defined(DOCUMENT_TYPES, d), `document type ${d}`).toBe(true);
  });
});

const PROFILE_FILES = ['ontology.ttl', 'recognition.ttl', 'shapes.ttl', 'standard-terms.ttl'];
const DECLARING = new Set(['owl:Class', 'rdfs:Class', 'owl:ObjectProperty', 'owl:DatatypeProperty', 'rdf:Property', 'aig:LifecycleStep']);

/** The classes, properties and lifecycle steps a Turtle file declares, by full IRI, with whether each has an rdfs:comment. */
function declarations(text: string): { iri: string; commented: boolean }[] {
  const prefixes = new Map<string, string>();
  for (const m of text.matchAll(/^@prefix\s+(\w*):\s*<([^>]*)>\s*\./gm)) prefixes.set(m[1], m[2]);
  const expand = (name: string) => {
    if (name.startsWith('<')) return name.slice(1, -1);
    const colon = name.indexOf(':');
    const ns = prefixes.get(name.slice(0, colon));
    return ns === undefined ? name : ns + name.slice(colon + 1);
  };
  // A statement starts on a line that is not indented; it runs to the next one.
  const blocks: string[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) blocks.push(line);
    else if (blocks.length > 0) blocks[blocks.length - 1] += `\n${line}`;
  }
  const out: { iri: string; commented: boolean }[] = [];
  for (const block of blocks) {
    const m = /^(\S+)\s+a\s+([^;.\n]+)/.exec(block);
    if (m === null || m[1].startsWith('@')) continue;
    const types = m[2].split(',').map((t) => t.trim());
    if (!types.some((t) => DECLARING.has(t))) continue;
    out.push({ iri: expand(m[1]), commented: /\brdfs:comment\b/.test(block) });
  }
  return out;
}

describe('the definitions cover what the profile declares', () => {
  it('has an rdfs:comment or a definition for each class, property and lifecycle step', () => {
    const declared = PROFILE_FILES.flatMap((f) => declarations(repo(`services/memory/semantics/profile/${f}`)));
    expect(declared.length).toBeGreaterThanOrEqual(50);
    expect(declared.filter((d) => d.iri.includes('lifecycleStep')).length).toBeGreaterThanOrEqual(5);
    const missing = declared.filter((d) => !d.commented && (TERM_DEFINITIONS[d.iri] ?? '').trim() === '').map((d) => d.iri);
    expect(missing).toEqual([]);
  });
});
