import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { CHAT_SPACE } from '../../chat/space';
import { readProfile, semanticsRefusal, type Profile } from '../../platform/semantics';
import { readLifecycle, type LifecycleStep } from '../../platform/statuses';
import { formatRoute, type Route } from '../../route';
import { DOCUMENT_TYPES, STATUSES, TERM_DEFINITIONS, WORK_ITEM_TYPES } from './definitions';
import { compact, termLabel } from './vocabulary';

type GraphRoute = Extract<Route, { view: 'graph' }>;

/** Ontology's Lifecycle tab, where a step and a status of the lookup lead (R18); a status does not lead to Tasks. */
const LIFECYCLE = formatRoute({ view: 'graph', tab: 'lifecycle' });

/** One read of the page: running, answered, or refused with the reason the page shows. */
type Read<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'failed'; reason: string };

interface Entry {
  key: string;
  name: string;
  /** The identifier shown beside the name, when the two differ. */
  identifier?: string;
  dataType: string;
  definition: string;
  /** What the entry shows below its definition. */
  details?: ReactNode;
  /** The texts besides the name that the search matches: the prefixed name, and its last part. */
  keys: string[];
}

interface Group {
  name: string;
  /** The read the group comes from; the definitions file's groups have none. */
  read?: Read<unknown>;
  entries: Entry[];
}

/** The identifiers a term is found by: its prefixed name and the part after its prefix. */
function termKeys(iri: string): string[] {
  const name = compact(iri);
  return name.includes(':') && name !== iri ? [name, name.slice(name.indexOf(':') + 1)] : [name];
}

/** The term's name, and its prefixed name beside it when the two differ. */
function termName(profile: Profile, iri: string): { name: string; identifier?: string } {
  const name = termLabel(profile, iri);
  const identifier = compact(iri);
  return name === identifier ? { name } : { name, identifier };
}

const names = (profile: Profile, iris: string[]) => iris.map((i) => termLabel(profile, i)).join(', ');

function Detail({ field, label, children }: { field: string; label: string; children: ReactNode }) {
  return (
    <p data-field={field} className="m-0 break-words">
      <span className="text-muted-foreground">{label}:</span> {children}
    </p>
  );
}

function readGroups(lifecycle: Read<LifecycleStep[]>, profile: Read<Profile>): Group[] {
  const steps: Entry[] =
    lifecycle.state !== 'ok'
      ? []
      : [...lifecycle.value]
          .sort((a, b) => a.order - b.order)
          .map((step) => {
            const identifier = step.iri === null ? undefined : compact(step.iri);
            const name = step.label ?? identifier ?? `Step ${step.order}`;
            return {
              key: step.iri ?? `step-${step.order}`,
              name,
              identifier: identifier !== undefined && identifier !== name ? identifier : undefined,
              dataType: 'Workflow step',
              definition: (step.iri === null ? undefined : TERM_DEFINITIONS[step.iri]) ?? '',
              keys: step.iri === null ? [] : termKeys(step.iri),
              details: (
                <>
                  {step.produces.length > 0 && <Detail field="produces" label="Produces">{step.produces.join(', ')}</Detail>}
                  {step.requiredSections.length > 0 && <Detail field="sections" label="Required sections">{step.requiredSections.join(', ')}</Detail>}
                  {step.work.length > 0 && <Detail field="work" label="Work">{step.work.join(', ')}</Detail>}
                  {step.checks.length > 0 && (
                    <Detail field="checks" label="Checks">
                      {step.checks.map((c) => c.label ?? (c.iri === null ? '' : compact(c.iri))).join(', ')}
                    </Detail>
                  )}
                  <p className="m-0">
                    <a href={LIFECYCLE} className="text-primary underline">
                      See it in the Lifecycle tab
                    </a>
                  </p>
                </>
              ),
            };
          });
  const p = profile.state === 'ok' ? profile.value : null;
  const classes: Entry[] =
    p === null
      ? []
      : p.classes.map((c) => ({
          key: c.iri,
          ...termName(p, c.iri),
          dataType: 'Class',
          definition: c.comment ?? TERM_DEFINITIONS[c.iri] ?? '',
          keys: termKeys(c.iri),
          details: c.subClassOf.length > 0 ? <Detail field="parents" label="Parent classes">{names(p, c.subClassOf)}</Detail> : undefined,
        }));
  const properties: Entry[] =
    p === null
      ? []
      : p.properties.map((prop) => ({
          key: prop.iri,
          ...termName(p, prop.iri),
          dataType: prop.kind === 'property' ? 'Property, property' : `Property, ${prop.kind}`,
          definition: prop.comment ?? TERM_DEFINITIONS[prop.iri] ?? '',
          keys: termKeys(prop.iri),
          details: (
            <>
              {prop.subPropertyOf.length > 0 && <Detail field="parents" label="Parent properties">{names(p, prop.subPropertyOf)}</Detail>}
              {prop.domain.length > 0 && <Detail field="domain" label="Domain">{names(p, prop.domain)}</Detail>}
              {prop.range.length > 0 && <Detail field="range" label="Range">{names(p, prop.range)}</Detail>}
            </>
          ),
        }));
  return [
    { name: 'Workflow steps', read: lifecycle, entries: steps },
    { name: 'Document types', entries: DOCUMENT_TYPES.map((d) => ({ key: d.name, name: d.name, dataType: 'Document', definition: d.definition, keys: [] })) },
    { name: 'Classes', read: profile, entries: classes },
    { name: 'Properties', read: profile, entries: properties },
  ];
}

const FIXED_GROUPS: Group[] = [
  {
    name: 'Work item types',
    entries: WORK_ITEM_TYPES.map((t) => ({
      key: t.name,
      name: t.name,
      dataType: 'Work item',
      definition: t.definition,
      keys: [],
      details: t.notSameAs === undefined ? undefined : <Detail field="not-same-as" label="Not the same as">{t.notSameAs}</Detail>,
    })),
  },
  {
    name: 'Statuses',
    entries: STATUSES.map((s) => ({
      key: s.name,
      name: s.name,
      dataType: 'Work item status',
      definition: s.definition,
      keys: [],
      details: (
        <p className="m-0">
          <a href={LIFECYCLE} className="text-primary underline">
            See it in the Lifecycle tab
          </a>
        </p>
      ),
    })),
  },
];

/** Whether an entry matches the lookup's text: its name, an identifier or its group's name contains it, in any case. */
function matches(group: Group, entry: Entry, text: string): boolean {
  const t = text.toLowerCase();
  return [entry.name, group.name, ...entry.keys].some((s) => s.toLowerCase().includes(t));
}

/**
 * The Ontology page's lookup (Ontology View REQ-08): what a word or a workflow means. It shows six groups of entries,
 * each with its name, its data type and its definition as visible text, and filters them as the person types, without
 * a request. The lifecycle and the profile are read separately, so that one refusal hides nothing of the other.
 */
export function LookupPage({ route }: { route: GraphRoute }) {
  const [text, setText] = useState(route.q ?? '');
  const [lifecycle, setLifecycle] = useState<Read<LifecycleStep[]>>({ state: 'loading' });
  const [profile, setProfile] = useState<Read<Profile>>({ state: 'loading' });

  // A new address (a link, Back) sets the field. Typing gives no new route, so the effect depends on the route and not on
  // its text: the menu link then also clears a text that was typed.
  useEffect(() => setText(route.q ?? ''), [route]);

  useEffect(() => {
    let live = true;
    readLifecycle().then(
      (value) => live && setLifecycle({ state: 'ok', value }),
      (e: unknown) => live && setLifecycle({ state: 'failed', reason: semanticsRefusal(e) }),
    );
    readProfile().then(
      (value) => live && setProfile({ state: 'ok', value }),
      (e: unknown) => live && setProfile({ state: 'failed', reason: semanticsRefusal(e) }),
    );
    return () => {
      live = false;
    };
  }, []);

  const type = (next: string) => {
    setText(next);
    // The address follows the text in place, so that one press of Back leaves the page, however many letters were typed.
    const hash = formatRoute({ ...route, q: next === '' ? undefined : next });
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${hash}`);
  };

  const groups = useMemo(() => [...FIXED_GROUPS, ...readGroups(lifecycle, profile)], [lifecycle, profile]);
  const filter = text.trim();
  const shown = groups.map((g) => ({ ...g, entries: filter === '' ? g.entries : g.entries.filter((e) => matches(g, e, filter)) }));
  const count = shown.reduce((n, g) => n + g.entries.length, 0);
  const loading = lifecycle.state === 'loading' || profile.state === 'loading';

  return (
    <div className={`h-full min-w-0 overflow-y-auto px-4 pt-4 sm:px-6 ${CHAT_SPACE}`}>
      <div className="mx-auto flex min-w-0 max-w-[960px] flex-col gap-4">
        <p className="m-0 text-muted-foreground">The vocabulary ships with Vertair and is not edited here.</p>
        <label className="flex min-w-0 flex-col gap-1">
          Look up a word or a workflow
          <input
            type="search"
            value={text}
            onChange={(e) => type(e.target.value)}
            className="w-full min-w-0 rounded-control border border-border bg-surface-sunken px-2 py-1"
          />
        </label>
        <p role="status" aria-live="polite" className="m-0 text-muted-foreground">
          {`${count} ${count === 1 ? 'entry' : 'entries'} shown${loading ? ', more loading' : ''}.`}
        </p>
        {!loading && filter !== '' && count === 0 && (
          <p data-field="no-match" className="m-0 break-words">
            No workflow or definition is named "{filter}". This page does not search tasks or documents.
          </p>
        )}
        {shown.map((g) => {
          const heading = <h2 className="score-subheading m-0 mb-2">{g.name}</h2>;
          if (g.read?.state === 'failed') {
            return (
              <section key={g.name} aria-label={g.name}>
                {heading}
                <p data-field="refusal" className="m-0 break-words rounded-control border border-destructive px-3 py-2 text-destructive">
                  {g.name} could not be read: {g.read.reason}
                </p>
              </section>
            );
          }
          if (g.read?.state === 'loading') {
            return (
              <section key={g.name} aria-label={g.name}>
                {heading}
                <p className="m-0 text-muted-foreground">Loading {g.name.toLowerCase()}…</p>
              </section>
            );
          }
          if (g.entries.length === 0) return null;
          return (
            <section key={g.name} aria-label={g.name}>
              {heading}
              <ul aria-label={g.name} className="m-0 flex list-none flex-col gap-3 p-0">
                {g.entries.map((e) => (
                  <li key={e.key} aria-label={e.name} className="min-w-0 break-words rounded-container border border-border bg-surface px-3 py-2">
                    <p className="m-0 break-words">
                      <strong data-field="name" className="break-words">
                        {e.name}
                      </strong>
                      {e.identifier !== undefined && (
                        <>
                          {' '}
                          <code data-field="identifier" className="break-all">
                            {e.identifier}
                          </code>
                        </>
                      )}
                      <span className="text-muted-foreground"> · </span>
                      <span data-field="type" className="text-muted-foreground">
                        {e.dataType}
                      </span>
                    </p>
                    <p data-field="definition" className="m-0 break-words">
                      {e.definition}
                    </p>
                    {e.details}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}
