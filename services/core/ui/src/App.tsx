import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { GateError, onGate, type Gate } from './platform/api';
import { readDecisions } from './platform/decisions';
import { readMe, refusalText } from './platform/library';
import { formatRoute, parseHash, useRoute, type ViewName } from './route';
import { Overview } from './views/Overview';
import { TaskView } from './views/TaskView';
import { FeaturesView } from './views/FeaturesView';
import { DocumentView } from './views/DocumentView';
import { DecisionCard } from './views/decisions/DecisionCard';
import { DecisionsView } from './views/decisions/DecisionsView';
import { OntologyView } from './views/ontology/OntologyView';
import { WorkflowView } from './views/workflow/WorkflowView';
import { PrototypeView } from './views/prototypes/PrototypeView';
import { NewPrdView } from './views/NewPrdView';
import { NewWorkItemView } from './views/NewWorkItemView';
import { WorkItemModal } from './components/WorkItemModal';
import { SearchPanel } from './components/SearchPanel';
import { FeatureModal } from './components/FeatureModal';
import { DocumentModal } from './components/DocumentModal';
import { sidewaysScroll } from './components/ui/sidewaysScroll';

/** Django's admin, one click from every view (UI Core Views REQ-03). */
const ADMIN_HREF = '/django-admin/';
/** v9.1's log-out page; confirming there ends the session. */
const LOGOUT_HREF = '/accounts/logout/';

const VIEWS: { view: ViewName; label: string }[] = [
  { view: 'overview', label: 'Overview' },
  { view: 'features', label: 'Features' },
  { view: 'tasks', label: 'Tasks' },
  { view: 'decisions', label: 'Decisions' },
  { view: 'documents', label: 'Documents' },
  { view: 'graph', label: 'Ontology' },
  { view: 'workflow', label: 'Workflow' },
  { view: 'prototypes', label: 'Prototypes' },
];

/** What shows instead of every view when Core names a gate (REQ-02): one link, or the refusal and the log-out link. */
function GatePage({ gate }: { gate: Gate }) {
  return (
    <main className="flex h-full items-center justify-center bg-background p-6">
      <div className="max-w-[480px] rounded-control border border-border bg-surface p-6">
        {gate.kind === 'login' && (
          <a href={gate.href} className="score-ui text-primary">
            Log in to Vertair
          </a>
        )}
        {gate.kind === 'enrol' && (
          <a href={gate.href} className="score-ui text-primary">
            Set up your second factor
          </a>
        )}
        {gate.kind === 'forbidden' && (
          <>
            <p role="alert" className="m-0 mb-4 text-destructive">
              {gate.error}
            </p>
            <a href={LOGOUT_HREF} className="score-ui text-primary">
              Log out
            </a>
          </>
        )}
      </div>
    </main>
  );
}

/** The shell (REQ-03): navigation with the current view marked, the person's name, the admin link and log-out. */
export default function App() {
  const [route, go] = useRoute();
  const [username, setUsername] = useState<string | null>(null);
  const [gate, setGate] = useState<Gate | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The document view stays mounted once opened, so unsaved edits survive a visit to another view.
  const [documentsOpened, setDocumentsOpened] = useState(route.view === 'documents');

  useEffect(() => onGate(setGate), []);
  useEffect(() => {
    let live = true;
    readMe().then(
      (me) => live && setUsername(me.username),
      (e) => {
        if (!live) return;
        if (e instanceof GateError) setGate(e.gate);
        else setError(refusalText(e));
      },
    );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (route.view === 'documents') setDocumentsOpened(true);
  }, [route.view]);
  // How many decisions wait for the person, across all projects (Decision Card REQ-03): read when the page loads, when the view changes and after an answer.
  const [answers, setAnswers] = useState(0);
  const onAnswered = useCallback(() => setAnswers((n) => n + 1), []);
  const [waiting, setWaiting] = useState<number | null>(null);
  const signedIn = username !== null;
  useEffect(() => {
    if (!signedIn) return;
    let live = true;
    readDecisions({ assignee: 'me' }).then(
      (decisions) => live && setWaiting(decisions.filter((d) => d.outcome === 'open').length),
      // An unknown number shows as none, never as zero.
      () => live && setWaiting(null),
    );
    return () => {
      live = false;
    };
  }, [signedIn, route.view, answers]);
  // The search panel (Universal Search REQ-02, REQ-03): open while the fragment holds `search`, or after the Search button
  // with nothing submitted yet. That second state is not in the fragment, and any change to a fragment without `search` ends it.
  const [searchOpen, setSearchOpen] = useState(false);
  useEffect(() => {
    const onChange = () => {
      if (parseHash(window.location.hash).search === undefined) setSearchOpen(false);
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  const panelOpen = (route.search !== undefined || searchOpen) && username !== null && gate === null;
  // The view behind the work item modal and the search panel is out of reach of keyboard and pointer while either is open (Work Item Modal REQ-01).
  const shell = useRef<HTMLDivElement>(null);
  const modalOpen = route.item !== undefined && username !== null && gate === null;
  // The feature modal over the Features view (Features View REQ-12), below the search panel and the work item modal.
  const openFeature = route.view === 'features' && username !== null && gate === null ? route.open : undefined;
  const featureOpen = openFeature !== undefined;
  // The document modal (REQ-12) above the feature modal and below the search panel; it can be open without a feature modal.
  const openDoc = route.view === 'features' && username !== null && gate === null ? route.doc : undefined;
  const docOpen = openDoc !== undefined;
  useLayoutEffect(() => {
    shell.current?.toggleAttribute('inert', modalOpen || panelOpen || featureOpen || docOpen);
  }, [modalOpen, panelOpen, featureOpen, docOpen]);
  const { item: openItem } = route;
  // When the panel closes, focus goes to the header's Search button, except after a document result, when it goes nowhere (R-3).
  // This passive effect runs after the layout effect above has taken `inert` off the shell.
  const searchButton = useRef<HTMLButtonElement>(null);
  const followedDocument = useRef(false);
  const panelWasOpen = useRef(panelOpen);
  useEffect(() => {
    if (panelWasOpen.current && !panelOpen) {
      // Over the feature modal or the document modal the header is inert, and that modal takes the focus itself.
      if (!followedDocument.current && !modalOpen && !featureOpen && !docOpen) searchButton.current?.focus();
      followedDocument.current = false;
    }
    panelWasOpen.current = panelOpen;
  }, [panelOpen, modalOpen, featureOpen, docOpen]);
  // Each document result followed from the panel closes the document view's library tray (REQ-04).
  const [trayCloses, setTrayCloses] = useState(0);
  const onDocumentResult = useCallback(() => {
    followedDocument.current = true;
    setTrayCloses((n) => n + 1);
  }, []);
  // Each click on a link to the documents view, the menu link included (Documents by Status REQ-11, REQ-13). A click on the
  // present address fires no `hashchange`, and the close of a modal can lead to the same address as a link in it, so the
  // signal comes from the click itself. It is taken in the capture phase, before any link's own handler.
  const [documentLinks, setDocumentLinks] = useState<{ count: number; ref?: string }>({ count: 0 });
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const link = (e.target as Element | null)?.closest?.('a[href]');
      const href = link?.getAttribute('href') ?? '';
      if (!href.startsWith('#')) return;
      const target = parseHash(href);
      if (target.view !== 'documents') return;
      setDocumentLinks((prev) => ({ count: prev.count + 1, ref: target.ref }));
    };
    window.addEventListener('click', onClick, true);
    return () => window.removeEventListener('click', onClick, true);
  }, []);
  const submitSearch = useCallback((text: string) => go({ ...parseHash(window.location.hash), search: text }), [go]);
  // Close goes to the same fragment without `search`; a panel with nothing submitted changes no fragment.
  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    const current = parseHash(window.location.hash);
    if (current.search !== undefined) go({ ...current, search: undefined });
  }, [go]);
  // When the view changes, the current link is brought into sight by scrolling the list of links only, never the page (BF-091).
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const list = nav.current;
    const link = list?.querySelector<HTMLElement>('[aria-current="page"]');
    // jsdom has no layout and no scrollTo on elements.
    if (!list || !link || typeof list.scrollTo !== 'function') return;
    list.scrollTo({ left: link.offsetLeft - (list.clientWidth - link.offsetWidth) / 2, behavior: 'smooth' });
  }, [route.view, username]);
  const closeItem = useCallback(() => go({ ...parseHash(window.location.hash), item: undefined }), [go]);
  // As for the work item modal, Close writes the address without `open`, so it never leaves the page; Back closes a modal opened from the page.
  const closeFeature = useCallback(() => {
    const current = parseHash(window.location.hash);
    if (current.view === 'features') go({ ...current, open: undefined });
  }, [go]);
  const closeDoc = useCallback(() => {
    const current = parseHash(window.location.hash);
    if (current.view === 'features') go({ ...current, doc: undefined });
  }, [go]);

  if (gate !== null) return <GatePage gate={gate} />;
  if (username === null) {
    return (
      <main className="flex h-full items-center justify-center bg-background p-6">
        {error === null ? <p className="text-muted-foreground">Loading…</p> : <p role="alert" className="text-destructive">{error}</p>}
      </main>
    );
  }

  return (
    <>
      {/* `isolate` keeps the shell's own dialogs, such as the document view's question about unsaved edits, below the search panel. */}
      <div ref={shell} className="isolate flex h-full w-full flex-col overflow-hidden bg-background font-sans text-foreground">
        {/* Narrower than 768 pixels the header has two rows: the name, Search and the account links, then the view links, which scroll sideways (BF-091).
            The first row must not wrap: a wrapping row breaks lines by each item's full width before it shrinks one, so there the username
            has a base width of zero and grows into the room left, and the spacer takes no part. */}
        <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 bg-inverse px-4 py-2 text-on-inverse md:flex-nowrap md:gap-x-6 md:px-6">
          <span className="score-subheading shrink-0">Vertair</span>
          <button
            ref={searchButton}
            type="button"
            onClick={() => setSearchOpen(true)}
            className="score-ui shrink-0 cursor-pointer whitespace-nowrap rounded-control border border-current bg-transparent px-2 py-0.5 text-cobalt-light"
          >
            Search
          </button>
          <nav ref={nav} aria-label="Views" className={`relative order-last flex min-w-0 basis-full gap-1 ${sidewaysScroll} md:order-none md:basis-auto`}>
            {VIEWS.map(({ view, label }) => {
              const current = route.view === view;
              return (
                <a
                  key={view}
                  href={formatRoute(view === 'tasks' ? { view, mine: false } : view === 'decisions' ? { view, mine: true, closed: false } : { view })}
                  aria-current={current ? 'page' : undefined}
                  className={`score-ui shrink-0 whitespace-nowrap rounded-control px-3 py-1 no-underline ${current ? 'bg-on-inverse text-inverse' : 'text-on-inverse-soft hover:text-on-inverse'}`}
                >
                  {label}
                  {view === 'decisions' && waiting !== null && (
                    <>
                      {' '}
                      <span data-field="waiting" className="ml-1 tabular-nums">
                        {waiting}
                      </span>
                      <span className="sr-only"> waiting for your answer</span>
                    </>
                  )}
                </a>
              );
            })}
          </nav>
          <span className="hidden md:block md:flex-1" />
          <span className="score-ui min-w-0 grow basis-0 truncate text-right md:grow-0 md:basis-auto md:text-left" aria-label="Signed in as">
            {username}
          </span>
          <a href={ADMIN_HREF} className="score-ui shrink-0 whitespace-nowrap text-cobalt-light">
            Admin
          </a>
          <a href={LOGOUT_HREF} className="score-ui shrink-0 whitespace-nowrap text-cobalt-light">
            Log out
          </a>
        </header>
        <main className="min-h-0 flex-1 overflow-auto">
          {route.view === 'overview' && <Overview username={username} />}
          {route.view === 'tasks' && <TaskView route={route} go={go} />}
          {route.view === 'features' && <FeaturesView route={route} go={go} />}
          {route.view === 'decisions' && <DecisionsView route={route} go={go} answers={answers} username={username} onClosed={onAnswered} />}
          {route.view === 'graph' && <OntologyView route={route} go={go} />}
          {route.view === 'workflow' && <WorkflowView route={route} go={go} />}
          {route.view === 'prototypes' && <PrototypeView route={route} go={go} />}
          {route.view === 'new-prd' && <NewPrdView route={route} go={go} />}
          {route.view === 'new-work-item' && <NewWorkItemView project={route.project} go={go} />}
          {documentsOpened && (
            <div hidden={route.view !== 'documents'} className="h-full">
              <DocumentView
                username={username}
                openRef={route.view === 'documents' ? route.ref : undefined}
                list={route.view === 'documents' ? route.list : undefined}
                go={go}
                active={route.view === 'documents' && !modalOpen && !panelOpen}
                shown={route.view === 'documents' && !modalOpen}
                trayCloses={trayCloses}
                documentLinks={documentLinks}
              />
            </div>
          )}
        </main>
      </div>
      {/* The work item modal comes first, so that its layout effect reads the link that opened it before the layers below it turn inert.
          For the same reason the document modal comes before the feature modal, whose links open it. */}
      {openItem !== undefined && <WorkItemModal key={openItem} itemId={openItem} username={username} onClose={closeItem} onAnswered={onAnswered} card={DecisionCard} />}
      {docOpen && <DocumentModal docId={openDoc} covered={modalOpen || panelOpen} onClose={closeDoc} />}
      {featureOpen && route.view === 'features' && <FeatureModal featureKey={openFeature} route={route} covered={modalOpen || panelOpen || docOpen} onClose={closeFeature} />}
      {panelOpen && <SearchPanel search={route.search} covered={modalOpen} onSubmit={submitSearch} onClose={closeSearch} onDocument={onDocumentResult} />}
    </>
  );
}
