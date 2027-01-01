import { formatRoute, type Route, type ViewName } from '../route';
import type { OpenThing } from './openThing';

/**
 * The page reference (Chat on every page, REQ-07): the page the person has open when they send a message. It holds these fields
 * and no others, and never the page's text, a document's content, a description, a comment or a picture.
 */
export interface Reference {
  /** The visible name of the view, `Tasks`. */
  page: string;
  /** The view's address inside Vertair, with its filters, `#/tasks?project=shop&status=ready`. */
  address: string;
  /** Only when something is open. `type` only for a work item. */
  open?: { kind: OpenThing['kind']; id: string; title: string; type?: string };
  /** Only when a document is open: whether it has unsaved changes. */
  unsaved?: boolean;
}

/** The limits that Core checks: a title, an address, and any other value. */
export const TITLE_LIMIT = 500;
export const ADDRESS_LIMIT = 2000;
export const VALUE_LIMIT = 200;

/** The visible name of each view: the name in the menu, and the heading of a form that has no menu entry. */
export const PAGE_NAMES: Record<ViewName, string> = {
  overview: 'Overview',
  features: 'Features',
  tasks: 'Tasks',
  decisions: 'Decisions',
  documents: 'Documents',
  graph: 'Ontology',
  workflow: 'Workflow',
  prototypes: 'Prototypes',
  'new-prd': 'New PRD',
  'new-work-item': 'New work item',
};

/** Every line break, U+2028 and U+2029 included; a value holds none. */
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/g;

/** A title on one line, cut to the limit without leaving half of a surrogate pair at its end. */
function cleanTitle(title: string): string {
  const line = title.replace(LINE_BREAK, ' ');
  if (line.length <= TITLE_LIMIT) return line;
  const cut = line.slice(0, TITLE_LIMIT);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The route without its filters: only what names the view's thing stays, the open item, feature, document and node, the
 * list beside a document, and Ontology's tab. A setting whose default differs from absent takes its default.
 */
function withoutFilters(route: Route): Route {
  const item = route.item === undefined ? {} : { item: route.item };
  switch (route.view) {
    case 'tasks':
      return { view: 'tasks', mine: false, ...item };
    case 'features':
      return { view: 'features', open: route.open, doc: route.doc, ...item };
    case 'documents':
      return { view: 'documents', ref: route.ref, ...(route.list === 'folders' ? { list: 'folders' as const } : {}), ...item };
    case 'graph':
      return { view: 'graph', node: route.node, ...(route.tab === 'lifecycle' ? { tab: 'lifecycle' as const } : {}), ...item };
    case 'decisions':
      return { view: 'decisions', mine: true, closed: false, ...item };
    default:
      return { view: route.view, ...item } as Route;
  }
}

/** The address of a route within Core's limit: with its filters when it fits, without them when not, and the bare view at last. */
function addressOf(route: Route): string {
  const full = formatRoute(route);
  if (full.length <= ADDRESS_LIMIT) return full;
  const bare = formatRoute(withoutFilters(route));
  return bare.length <= ADDRESS_LIMIT ? bare : `#/${route.view}`;
}

/**
 * The reference for the page as it is now: the route shown and the topmost open thing. A thing with no title, or whose id or type
 * is longer than Core accepts, gives no `open`; the address still names it.
 */
export function makeReference(route: Route, openThing: OpenThing | null): Reference {
  const reference: Reference = { page: PAGE_NAMES[route.view], address: addressOf(route) };
  if (openThing === null || openThing.title.trim() === '' || openThing.id === '' || openThing.id.length > VALUE_LIMIT) return reference;
  const title = cleanTitle(openThing.title);
  if (openThing.kind === 'work-item') {
    const type = openThing.type.replace(LINE_BREAK, ' ');
    if (type === '' || type.length > VALUE_LIMIT) return reference;
    reference.open = { kind: 'work-item', id: openThing.id, title, type };
  } else {
    reference.open = { kind: openThing.kind, id: openThing.id, title };
    if (openThing.kind === 'document') reference.unsaved = openThing.unsaved;
  }
  return reference;
}

/** The words of the line above the message box, after "About: ": `task · Repair the search`, `Tasks`, and `unsaved changes`. */
export function referenceWords(reference: Reference): string {
  const { open } = reference;
  if (open === undefined) return reference.page;
  const kind = open.kind === 'work-item' ? (open.type ?? 'work item') : open.kind;
  const words = `${kind} · ${open.title}`;
  return reference.unsaved === true ? `${words} · unsaved changes` : words;
}
