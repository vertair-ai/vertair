// The view and its filters live in the URL's fragment (UI Core Views REQ-01): `/#/tasks?project=alpha&type=story`.
// A reload or a shared link opens the same view, and no view adds a path.
import { useCallback, useEffect, useState } from 'react';

/** The views' own routes. */
type ViewRoute =
  | { view: 'overview' }
  | {
      view: 'tasks';
      project?: string;
      type?: string;
      /** "Assigned to me". */
      mine: boolean;
      /** The statuses whose columns show; undefined shows every column. */
      status?: string[];
      /** The PRD filter (Work Item Modal REQ-07): a document's id, or `none` for "No PRD"; undefined is "All". */
      prd?: string;
      /** The Feature filter: a document's id, or `none` for "No feature"; undefined is "All". */
      feature?: string;
      /**
       * The Parked filter (Verdict Check and Rework REQ-09): only the items with the parked marker, at any status. It is
       * not a status, so it has its own key, `parked=1`, and never reads or writes `status`, which may name a custom `parked` status.
       */
      parked?: boolean;
    }
  | {
      view: 'features';
      project?: string;
      /** The PRD filter: a PRD's id, or `none` for "No PRD"; undefined is "All". */
      prd?: string;
      /** The group a narrow window shows; undefined is the default, In progress. */
      group?: 'planned' | 'delivered';
      /** "Show replaced features", `replaced=1`. */
      replaced?: boolean;
      /** The key of the feature whose modal shows over the view. */
      open?: string;
      /** The id of the document whose modal shows over the view. */
      doc?: string;
    }
  /**
   * The documents view: the document it shows, and the list beside it (Documents by Status REQ-11). `list=folders` shows the
   * folder tree; absent, or any other value, is the default, the list "By status".
   */
  | { view: 'documents'; ref?: string; list?: 'folders' }
  /**
   * The ontology view (Ontology View REQ-04): the graph opens only at an address that names its node. An old address's
   * `class` key is ignored. Without a node it is the lookup page, and `q` is the text of its lookup (REQ-08), kept as typed, inner spaces included.
   * `tab=lifecycle` opens the Lifecycle tab beside the lookup; any other value is no tab. A node opens its graph whatever `tab` says.
   */
  | { view: 'graph'; node?: string; q?: string; tab?: 'lifecycle' }
  /** The prototype view (Prototype View REQ-02): a project's recorded beta and preview URLs. */
  | { view: 'prototypes'; project?: string }
  /** The decisions view (Decision Card REQ-03): "Assigned to me" is on unless `mine=0`; `closed` adds closed decisions. */
  | { view: 'decisions'; project?: string; mine: boolean; closed: boolean }
  /** The New PRD form (New PRD REQ-03): the project it opens with, when the link names one. */
  | { view: 'new-prd'; project?: string }
  /** The new work item form (Write a Story REQ-04): the project it opens with, when the link names one. */
  | { view: 'new-work-item'; project?: string };

/**
 * Every view's fragment accepts `item`, the id of the work item whose modal shows over the view (Work Item Modal REQ-01),
 * and `search`, the submitted text whose results the search panel shows over the view (Universal Search REQ-03).
 */
export type Route = ViewRoute & { search?: string; item?: string };

export type ViewName = Route['view'];

/** The route a fragment names; a fragment that names no view opens the overview (REQ-03). */
export function parseHash(hash: string): Route {
  const route: Route = parseView(hash);
  const params = new URLSearchParams(hash.replace(/^#/, '').split('?').slice(1).join('?'));
  // A search is trimmed when it is read, so a hand-written link with white space at its ends, or only white space, works too.
  const search = params.get('search')?.trim();
  if (search !== undefined && search !== '') route.search = search;
  const item = params.get('item');
  if (item !== null && item !== '') route.item = item;
  return route;
}

function parseView(hash: string): ViewRoute {
  const body = hash.replace(/^#/, '');
  const q = body.indexOf('?');
  const path = (q < 0 ? body : body.slice(0, q)).replace(/^\/+|\/+$/g, '');
  const params = new URLSearchParams(q < 0 ? '' : body.slice(q + 1));
  const one = (key: string) => {
    const value = params.get(key);
    return value === null || value === '' ? undefined : value;
  };
  if (path === 'tasks') {
    const status = params.has('status') ? params.getAll('status').filter((s) => s !== '') : undefined;
    return { view: 'tasks', project: one('project'), type: one('type'), mine: params.get('mine') === '1', status, prd: one('prd'), feature: one('feature'), ...(params.get('parked') === '1' ? { parked: true } : {}) };
  }
  if (path === 'features') {
    // An unknown group, and the default one, read as the default.
    const group = one('group');
    return {
      view: 'features',
      project: one('project'),
      prd: one('prd'),
      group: group === 'planned' || group === 'delivered' ? group : undefined,
      ...(params.get('replaced') === '1' ? { replaced: true } : {}),
      open: one('open'),
      doc: one('doc'),
    };
  }
  if (path === 'documents') return { view: 'documents', ref: one('ref'), ...(one('list') === 'folders' ? { list: 'folders' as const } : {}) };
  if (path === 'graph') return { view: 'graph', node: one('node'), q: one('q'), ...(one('tab') === 'lifecycle' ? { tab: 'lifecycle' as const } : {}) };
  // The old addresses of the Workflow page, which is gone, read as its new places, so a saved link still works and, since
  // reading an address writes none, Back works as if the new address had been opened. The lifecycle is the same for every
  // project, so its project is dropped; any other tab, or none, is the statuses, which stand on Tasks with the same project.
  if (path === 'workflow') return one('tab') === 'lifecycle' ? { view: 'graph', tab: 'lifecycle' } : { view: 'tasks', project: one('project'), mine: false };
  if (path === 'prototypes') return { view: 'prototypes', project: one('project') };
  if (path === 'decisions') return { view: 'decisions', project: one('project'), mine: params.get('mine') !== '0', closed: params.get('closed') === '1' };
  if (path === 'new-prd') return { view: 'new-prd', project: one('project') };
  if (path === 'new-work-item') return { view: 'new-work-item', project: one('project') };
  return { view: 'overview' };
}

/** The fragment for a route, parameters in a fixed order. */
export function formatRoute(route: Route): string {
  const params = new URLSearchParams();
  if (route.view === 'tasks') {
    if (route.project !== undefined) params.set('project', route.project);
    if (route.type !== undefined) params.set('type', route.type);
    if (route.mine) params.set('mine', '1');
    if (route.prd !== undefined) params.set('prd', route.prd);
    if (route.feature !== undefined) params.set('feature', route.feature);
    if (route.parked) params.set('parked', '1');
    if (route.status !== undefined) {
      if (route.status.length === 0) params.append('status', '');
      for (const s of route.status) params.append('status', s);
    }
  } else if (route.view === 'features') {
    if (route.project !== undefined) params.set('project', route.project);
    if (route.prd !== undefined) params.set('prd', route.prd);
    if (route.group !== undefined) params.set('group', route.group);
    if (route.replaced) params.set('replaced', '1');
    if (route.open !== undefined) params.set('open', route.open);
    if (route.doc !== undefined) params.set('doc', route.doc);
  } else if (route.view === 'documents') {
    // `list` is written also when there is no `ref` (Documents by Status REQ-11).
    if (route.ref !== undefined) params.set('ref', route.ref);
    if (route.list === 'folders') params.set('list', 'folders');
  } else if (route.view === 'graph') {
    if (route.node !== undefined) params.set('node', route.node);
    // The lookup's text is written as typed, not trimmed; an empty one is absent.
    if (route.q !== undefined && route.q !== '') params.set('q', route.q);
    if (route.tab === 'lifecycle') params.set('tab', 'lifecycle');
  } else if (route.view === 'prototypes') {
    if (route.project !== undefined) params.set('project', route.project);
  } else if (route.view === 'decisions') {
    if (route.project !== undefined) params.set('project', route.project);
    if (!route.mine) params.set('mine', '0');
    if (route.closed) params.set('closed', '1');
  } else if (route.view === 'new-prd' || route.view === 'new-work-item') {
    if (route.project !== undefined) params.set('project', route.project);
  }
  // `search` after the view's own parameters and before `item`; an empty one is absent.
  const search = route.search?.trim();
  if (search !== undefined && search !== '') params.set('search', search);
  if (route.item !== undefined && route.item !== '') params.set('item', route.item);
  const query = params.toString();
  return `#/${route.view}${query === '' ? '' : `?${query}`}`;
}

/** The fragment that opens work item `id` over the current view: the current fragment with `item` set, `search` kept (Work Item Modal REQ-01). */
export function itemHref(id: string): string {
  return formatRoute({ ...parseHash(window.location.hash), item: id });
}

/** The current route, following the fragment; `go` changes it. */
export function useRoute(): [Route, (next: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  const go = useCallback((next: Route) => {
    const hash = formatRoute(next);
    if (window.location.hash !== hash) window.location.hash = hash;
    setRoute(parseHash(hash));
  }, []);
  return [route, go];
}
