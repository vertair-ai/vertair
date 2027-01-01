import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { GateError } from '../../platform/api';
import { readListing } from '../../platform/library';
import { query, readProfile, semanticsRefusal, type Profile, type QueryAnswer } from '../../platform/semantics';
import { formatRoute, parseHash, type Route } from '../../route';
import { LifecycleTab } from '../workflow/LifecycleTab';
import { GraphCanvas, Legend, type Selection } from './GraphCanvas';
import { addPage, clearAround, loadedOffsets, nextOffset, startGraph, type Graph } from './graph';
import { layout, type Point } from './layout';
import { LookupPage } from './LookupPage';
import { EdgePanel, NodePanel } from './Panels';
import { neighboursQuery, nodeQuery } from './queries';
import { listedDocuments, type ListedDocument } from './sources';
import { CHAT_SPACE } from '../../chat/space';

type GraphRoute = Extract<Route, { view: 'graph' }>;

/**
 * The ontology view (Ontology View REQ-04 … REQ-08). The graph starts from the one node the fragment names, draws that node and its neighbours one hop away, and draws more only when a person asks: one node's next
 * hop, or the next page of its neighbours. Every read is one bounded query through Core's relay.
 */
export function OntologyView({ route, go }: { route: GraphRoute; go: (next: Route) => void }) {
  // Without a node the page is the tabs Look up and Lifecycle (REQ-08, R16); the graph shows only at an address that names one, whatever `tab` says.
  return route.node === undefined ? <OntologyTabs route={route} go={go} /> : <GraphView node={route.node} />;
}

const TABS = [
  { tab: undefined, label: 'Look up', id: 'ontology-tab-lookup' },
  { tab: 'lifecycle', label: 'Lifecycle', id: 'ontology-tab-lifecycle' },
] as const;

/**
 * Ontology without a node (R16): the heading, then the tabs "Look up" and "Lifecycle", then the chosen tab, which scrolls
 * inside the view and ends with the space under the Chat button. The arrow keys move between the tabs, as on a tab list.
 */
function OntologyTabs({ route, go }: { route: GraphRoute; go: (next: Route) => void }) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const current = TABS.findIndex((t) => t.tab === route.tab);

  const choose = (index: number) => {
    const { tab } = TABS[index];
    // Typing in the lookup changes the address without a new route, so its text is read from the address itself.
    const now = parseHash(window.location.hash);
    const q = now.view === 'graph' && now.node === undefined ? now.q : route.q;
    const next: GraphRoute = { ...route, q };
    delete next.tab;
    go(tab === undefined ? next : { ...next, tab });
  };

  const onKeyDown = (e: KeyboardEvent, index: number) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : step === 0 ? null : (index + step + TABS.length) % TABS.length;
    if (to === null) return;
    e.preventDefault();
    choose(to);
    buttons.current[to]?.focus();
  };

  const selected = TABS[current];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-w-0 px-4 pt-4 sm:px-6">
        <div className="mx-auto flex min-w-0 max-w-[960px] flex-col gap-3">
          <h1 className="score-title m-0">Ontology</h1>
          <div role="tablist" aria-label="Ontology tabs" className="score-ui flex flex-wrap gap-2">
            {TABS.map((t, i) => (
              <button
                key={t.id}
                ref={(el) => {
                  buttons.current[i] = el;
                }}
                id={t.id}
                type="button"
                role="tab"
                aria-selected={i === current}
                aria-controls={`${t.id}-panel`}
                tabIndex={i === current ? 0 : -1}
                onClick={() => choose(i)}
                onKeyDown={(e) => onKeyDown(e, i)}
                className={`rounded-control border px-3 py-1 ${i === current ? 'border-primary' : 'border-border'}`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div role="tabpanel" id={`${selected.id}-panel`} aria-labelledby={selected.id} className="min-h-0 flex-1">
        {selected.tab === 'lifecycle' ? (
          <div className={`h-full min-w-0 overflow-y-auto px-4 pt-4 sm:px-6 ${CHAT_SPACE}`}>
            <LifecycleTab />
          </div>
        ) : (
          <LookupPage route={route} />
        )}
      </div>
    </div>
  );
}

/** The lookup page, the graph's entry point (REQ-08). */
const LOOKUP = formatRoute({ view: 'graph' });

/** The graph, from the node the fragment names. */
function GraphView({ node }: { node: string }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [documents, setDocuments] = useState<ListedDocument[]>([]);
  const [graph, setGraph] = useState<Graph | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [signal, setSignal] = useState<{ incomplete: boolean; reasons: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Set once both reads of the start node answered and the graph holds nothing about it: no statement, no neighbour.
  const [unknown, setUnknown] = useState(false);
  const graphRef = useRef<Graph | null>(null);
  const positionsRef = useRef<Record<string, Point>>({});
  const generation = useRef(0);

  const update = useCallback((next: (g: Graph) => Graph) => {
    if (graphRef.current === null) return;
    graphRef.current = next(graphRef.current);
    setGraph(graphRef.current);
  }, []);

  /**
   * Sends one query; the answer's incompleteness signal is the view's. A refusal is shown and answers null. A query
   * may be passed as its builder, so that a builder's refusal (a malformed IRI from the fragment) is shown the same way.
   */
  const run = useCallback(async (sparql: string | (() => string)): Promise<QueryAnswer | null> => {
    try {
      const answer = await query(typeof sparql === 'string' ? sparql : sparql());
      setSignal({ incomplete: answer.incomplete, reasons: answer.reasons });
      return answer;
    } catch (e) {
      if (!(e instanceof GateError)) setError(semanticsRefusal(e));
      return null;
    }
  }, []);

  useEffect(() => {
    let live = true;
    const failed = (e: unknown) => live && !(e instanceof GateError) && setError(semanticsRefusal(e));
    readProfile().then((p) => live && setProfile(p), failed);
    readListing().then((l) => live && setDocuments(listedDocuments(l)), failed);
    return () => {
      live = false;
    };
  }, []);

  /** Reads one more page of `iri`'s neighbours, if any is left. */
  const expand = useCallback(
    async (iri: string) => {
      const g = graphRef.current;
      if (g === null) return;
      const offset = nextOffset(g, iri);
      if (offset === null) return;
      const mine = generation.current;
      const answer = await run(neighboursQuery(iri, offset));
      if (answer === null || mine !== generation.current) return;
      update((current) => addPage(current, iri, offset, answer.rows));
    },
    [run, update],
  );

  /** Reads again every page read for `iri`, after an assertion call changed what is about it. */
  const refresh = useCallback(
    async (iri: string) => {
      const g = graphRef.current;
      if (g === null) return;
      const offsets = loadedOffsets(g, iri);
      const mine = generation.current;
      const answers: { offset: number; answer: QueryAnswer }[] = [];
      for (const offset of offsets) {
        const answer = await run(neighboursQuery(iri, offset));
        if (answer === null || mine !== generation.current) return;
        answers.push({ offset, answer });
      }
      update((current) => answers.reduce((acc, { offset, answer }) => addPage(acc, iri, offset, answer.rows), clearAround(current, iri)));
    },
    [run, update],
  );

  // The start node: its own read, then its first page of neighbours.
  useEffect(() => {
    const start = node;
    generation.current++;
    const mine = generation.current;
    graphRef.current = null;
    positionsRef.current = {};
    setGraph(null);
    setSelection(null);
    setError(null);
    setUnknown(false);
    void (async () => {
      const own = await run(() => nodeQuery(start));
      if (own === null || mine !== generation.current) return;
      const ownStatement = own.rows.some((row) => Object.values(row).some((v) => v !== undefined));
      graphRef.current = startGraph(start, own.rows);
      // A node with no statement of its own is drawn only once its first page shows it has a neighbour.
      if (ownStatement) setGraph(graphRef.current);
      setSelection({ kind: 'node', iri: start });
      await expand(start);
      if (mine !== generation.current) return;
      // A failed page read leaves no paging, so only an answered read can say the node has no neighbour.
      if (!ownStatement && graphRef.current?.paging[start]?.total === 0) {
        setGraph(null);
        setUnknown(true);
      }
    })();
  }, [node, run, expand]);

  const positions = useMemo(() => {
    if (graph === null) return {};
    positionsRef.current = layout(graph, positionsRef.current);
    return positionsRef.current;
  }, [graph]);

  const selectedEdge = selection?.kind === 'edge' && graph !== null ? graph.edges[selection.key] : undefined;

  return (
    <div className="flex min-h-0 flex-col px-4 py-4 md:h-full md:px-6">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h1 className="score-title m-0">Ontology</h1>
        <a href={LOOKUP} className="text-primary underline">
          Look up a word or a workflow
        </a>
      </div>
      {error !== null && (
        <p role="alert" className="mb-3 rounded-control border border-destructive px-3 py-2 text-destructive">
          {error}
        </p>
      )}
      {signal?.incomplete === true && (
        <p role="status" aria-label="Incomplete" className="mb-3 rounded-control border border-caution px-3 py-2">
          The graph is incomplete: {signal.reasons === '' ? 'Memory gave no reason.' : signal.reasons}
        </p>
      )}
      {unknown ? (
        <p data-field="unknown" className="m-0 break-all">
          The graph holds nothing about {node}.{' '}
          <a href={LOOKUP} className="text-primary underline">
            Go to the lookup page
          </a>
        </p>
      ) : (
        // Below 768 pixels the canvas takes the page's width and a height of its own, and the panel follows below it.
        <div className="flex min-h-0 flex-1 flex-col gap-4 md:flex-row">
          <div className="flex w-full min-w-0 flex-col gap-2 md:flex-1">
            <Legend />
            <div data-field="canvas" className="h-[60vh] min-h-[280px] w-full rounded-container border border-border bg-surface md:h-auto md:min-h-0 md:flex-1">
              {graph === null ? (
                <p className="m-4 text-muted-foreground">{error === null ? 'Loading…' : 'No graph to draw.'}</p>
              ) : (
                <GraphCanvas graph={graph} positions={positions} profile={profile} selection={selection} onSelect={setSelection} />
              )}
            </div>
          </div>
          {/* The panel is the right side at 768 pixels and wider, and the last area below; it ends with the space under the Chat button. */}
          <aside aria-label="Panel" className={`w-full md:w-[340px] md:shrink-0 md:overflow-y-auto ${CHAT_SPACE}`}>
            {graph !== null && selection?.kind === 'node' && (
              <NodePanel key={selection.iri} iri={selection.iri} graph={graph} profile={profile} documents={documents} run={run} onExpand={expand} onChanged={refresh} />
            )}
            {graph !== null && selectedEdge !== undefined && (
              <EdgePanel
                key={selectedEdge.key}
                edge={selectedEdge}
                graph={graph}
                profile={profile}
                documents={documents}
                run={run}
                onSelectNode={(iri) => setSelection({ kind: 'node', iri })}
              />
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
