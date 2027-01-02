import { formatRoute, itemHref, parseHash } from './route';

test('a fragment that names no view opens the overview', () => {
  expect(parseHash('')).toEqual({ view: 'overview' });
  expect(parseHash('#/')).toEqual({ view: 'overview' });
  expect(parseHash('#/nowhere?x=1')).toEqual({ view: 'overview' });
});

test('the task view keeps its four filters in the fragment', () => {
  expect(parseHash('#/tasks?project=alpha&type=story')).toEqual({ view: 'tasks', project: 'alpha', type: 'story', mine: false, status: undefined });
  expect(parseHash('#/tasks?project=alpha&mine=1&status=ready&status=done')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: true, status: ['ready', 'done'] });
  // An empty status parameter means no column is chosen.
  expect(parseHash('#/tasks?status=')).toEqual({ view: 'tasks', project: undefined, type: undefined, mine: false, status: [] });
});

test('format and parse round-trip every route', () => {
  const routes = [
    { view: 'overview' as const },
    { view: 'tasks' as const, project: 'a b', type: 'task', mine: true, status: ['in-progress', 'needs-clarification'] },
    { view: 'tasks' as const, project: 'p', type: undefined, mine: false, status: [] },
    { view: 'documents' as const, ref: 'git/library/strategy/a b.md' },
    { view: 'graph' as const, node: 'urn:vertair:artifact:0a1b#x' },
    { view: 'graph' as const, node: undefined },
    { view: 'graph' as const, node: undefined, q: ' a  b ' },
  ];
  for (const r of routes) expect(parseHash(formatRoute(r))).toEqual({ ...(r.view === 'tasks' ? { type: undefined } : {}), ...r });
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false })).toBe('#/tasks?project=alpha');
  expect(formatRoute({ view: 'documents' })).toBe('#/documents');
});

test("the lookup page keeps its text in the fragment's own key q, inner and outer spaces as typed (Ontology View REQ-08)", () => {
  expect(parseHash('#/graph?q=draft')).toEqual({ view: 'graph', node: undefined, q: 'draft' });
  expect(formatRoute({ view: 'graph', q: 'draft  the ' })).toBe('#/graph?q=draft++the+');
  expect(parseHash(formatRoute({ view: 'graph', q: ' draft  the ' }))).toMatchObject({ view: 'graph', q: ' draft  the ' });
  expect(formatRoute({ view: 'graph', q: '' })).toBe('#/graph');
  expect(parseHash('#/graph?q=')).toMatchObject({ q: undefined });
  // `search` is every view's own key, for another purpose.
  expect(parseHash('#/graph?q=bug&search=x')).toMatchObject({ view: 'graph', q: 'bug', search: 'x' });
  expect(formatRoute({ view: 'graph', q: 'bug', search: 'x' })).toBe('#/graph?q=bug&search=x');
});

test('the ontology view keeps its node in the fragment, and ignores the old key class', () => {
  expect(parseHash('#/graph?node=urn%3Avertair%3Awork-item%3Aw1')).toEqual({ view: 'graph', node: 'urn:vertair:work-item:w1' });
  expect(parseHash('#/graph')).toEqual({ view: 'graph', node: undefined });
  expect(formatRoute({ view: 'graph', node: 'urn:vertair:work-item:w1' })).toBe('#/graph?node=urn%3Avertair%3Awork-item%3Aw1');
  expect(formatRoute({ view: 'graph' })).toBe('#/graph');
  // An old address that still carries `class` opens the same page.
  expect(parseHash('#/graph?node=n&class=urn%3Avertair%3Aontology%3AWorkItem')).toEqual({ view: 'graph', node: 'n' });
  expect(parseHash('#/graph?class=urn%3Avertair%3Aontology%3AWorkItem')).toEqual({ view: 'graph', node: undefined });
});

test('A6: the old addresses of the Workflow page read as Tasks with the project, or as the Lifecycle tab of Ontology', () => {
  const tasks = (project?: string) => ({ view: 'tasks', project, mine: false });
  expect(parseHash('#/workflow')).toEqual(tasks());
  expect(parseHash('#/workflow?project=alpha')).toEqual(tasks('alpha'));
  expect(parseHash('#/workflow?project=alpha&tab=statuses')).toEqual(tasks('alpha'));
  // Any tab other than lifecycle is the statuses.
  expect(parseHash('#/workflow?project=alpha&tab=other')).toEqual(tasks('alpha'));
  expect(parseHash('#/workflow?tab=')).toEqual(tasks());
  // The lifecycle is the same for every project, so the project is dropped.
  expect(parseHash('#/workflow?tab=lifecycle')).toEqual({ view: 'graph', tab: 'lifecycle' });
  expect(parseHash('#/workflow?project=alpha&tab=lifecycle')).toEqual({ view: 'graph', tab: 'lifecycle' });
  // An open item and a search stay.
  expect(parseHash('#/workflow?project=alpha&tab=statuses&search=login&item=w1')).toEqual({ ...tasks('alpha'), search: 'login', item: 'w1' });
  expect(parseHash('#/workflow?project=alpha&tab=lifecycle&search=login&item=w1')).toEqual({ view: 'graph', tab: 'lifecycle', search: 'login', item: 'w1' });
  // Written again, they are the new addresses.
  expect(formatRoute(parseHash('#/workflow?project=alpha&tab=statuses&item=w1'))).toBe('#/tasks?project=alpha&item=w1');
  expect(formatRoute(parseHash('#/workflow?project=alpha&tab=lifecycle&search=x'))).toBe('#/graph?tab=lifecycle&search=x');
});

test('the prototype view keeps its project in the fragment', () => {
  expect(parseHash('#/prototypes?project=alpha')).toEqual({ view: 'prototypes', project: 'alpha' });
  expect(parseHash('#/prototypes')).toEqual({ view: 'prototypes', project: undefined });
  expect(formatRoute({ view: 'prototypes', project: 'alpha' })).toBe('#/prototypes?project=alpha');
  expect(formatRoute({ view: 'prototypes' })).toBe('#/prototypes');
});

test('every view accepts item, which stands beside its own parameters and changes none of them', () => {
  expect(parseHash('#/tasks?project=alpha&type=story&item=w1')).toEqual({ view: 'tasks', project: 'alpha', type: 'story', mine: false, status: undefined, item: 'w1' });
  expect(parseHash('#/overview?item=w1')).toEqual({ view: 'overview', item: 'w1' });
  expect(parseHash('#/documents?ref=git%2Fa&item=w1')).toEqual({ view: 'documents', ref: 'git/a', item: 'w1' });
  expect(parseHash('#/graph?node=n&item=w1')).toEqual({ view: 'graph', node: 'n', item: 'w1' });
  expect(parseHash('#/graph?tab=lifecycle&item=w1')).toEqual({ view: 'graph', node: undefined, q: undefined, tab: 'lifecycle', item: 'w1' });
  expect(parseHash('#/prototypes?project=p&item=w1')).toEqual({ view: 'prototypes', project: 'p', item: 'w1' });
  expect(parseHash('#/decisions?item=w1')).toEqual({ view: 'decisions', project: undefined, mine: true, closed: false, item: 'w1' });
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false, item: 'w1' })).toBe('#/tasks?project=alpha&item=w1');
  expect(formatRoute({ view: 'overview', item: 'w1' })).toBe('#/overview?item=w1');
  expect(formatRoute({ view: 'documents', ref: 'a', item: 'w1' })).toBe('#/documents?ref=a&item=w1');
});

test('an empty item counts as absent', () => {
  expect(parseHash('#/tasks?item=')).toEqual({ view: 'tasks', project: undefined, type: undefined, mine: false, status: undefined });
  expect('item' in parseHash('#/tasks?item=')).toBe(false);
  expect(formatRoute({ view: 'tasks', mine: false, item: '' })).toBe('#/tasks');
});

test('the decisions view keeps project, mine and closed; "Assigned to me" is on unless mine=0', () => {
  expect(parseHash('#/decisions')).toEqual({ view: 'decisions', project: undefined, mine: true, closed: false });
  expect(parseHash('#/decisions?project=alpha&mine=0&closed=1')).toEqual({ view: 'decisions', project: 'alpha', mine: false, closed: true });
  expect(parseHash('#/decisions?mine=1&closed=0')).toEqual({ view: 'decisions', project: undefined, mine: true, closed: false });
  expect(formatRoute({ view: 'decisions', mine: true, closed: false })).toBe('#/decisions');
  expect(formatRoute({ view: 'decisions', project: 'alpha', mine: false, closed: true })).toBe('#/decisions?project=alpha&mine=0&closed=1');
  for (const r of [{ view: 'decisions' as const, project: 'a b', mine: false, closed: true }, { view: 'decisions' as const, mine: true, closed: false, item: 'x' }]) {
    expect(parseHash(formatRoute(r))).toEqual(r);
  }
});

test('the tasks fragment carries prd and feature, a document id or none, and an empty value is "All"', () => {
  expect(parseHash('#/tasks?project=alpha&prd=p1&feature=none')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: false, status: undefined, prd: 'p1', feature: 'none' });
  expect(parseHash('#/tasks?prd=&feature=')).toEqual({ view: 'tasks', project: undefined, type: undefined, mine: false, status: undefined });
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: true, prd: 'p1', feature: 'f1', item: 'w' })).toBe('#/tasks?project=alpha&mine=1&prd=p1&feature=f1&item=w');
  const r = { view: 'tasks' as const, project: 'p', type: 't', mine: false, status: ['ready'], prd: 'none', feature: 'f', item: 'w' };
  expect(parseHash(formatRoute(r))).toEqual(r);
});

test('itemHref is the current fragment with item set', () => {
  window.location.hash = '#/tasks?project=alpha&type=story&mine=1';
  expect(itemHref('w1')).toBe('#/tasks?project=alpha&type=story&mine=1&item=w1');
  window.location.hash = '#/tasks?project=alpha&item=w0';
  expect(itemHref('w1')).toBe('#/tasks?project=alpha&item=w1');
});

describe('search in the fragment (Universal Search REQ-03)', () => {
  test('every view accepts search, which stands beside its own parameters and item and changes none of them', () => {
    expect(parseHash('#/tasks?project=alpha&search=backup')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: false, status: undefined, search: 'backup' });
    expect(parseHash('#/overview?search=a+b&item=w1')).toEqual({ view: 'overview', search: 'a b', item: 'w1' });
    // Both orders are read.
    expect(parseHash('#/documents?ref=git%2Fa&item=w1&search=x')).toEqual({ view: 'documents', ref: 'git/a', search: 'x', item: 'w1' });
    expect(parseHash('#/graph?search=x')).toEqual({ view: 'graph', node: undefined, search: 'x' });
    expect(parseHash('#/workflow?search=x')).toEqual({ view: 'tasks', project: undefined, mine: false, search: 'x' });
    expect(parseHash('#/prototypes?search=x')).toEqual({ view: 'prototypes', project: undefined, search: 'x' });
    expect(parseHash('#/decisions?mine=0&search=x')).toEqual({ view: 'decisions', project: undefined, mine: false, closed: false, search: 'x' });
  });

  test('search is written after the view\'s own parameters and before item', () => {
    expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false, search: 'backup' })).toBe('#/tasks?project=alpha&search=backup');
    expect(formatRoute({ view: 'tasks', project: 'alpha', mine: true, search: 'backup', item: 'w1' })).toBe('#/tasks?project=alpha&mine=1&search=backup&item=w1');
    expect(formatRoute({ view: 'overview', search: 'two words' })).toBe('#/overview?search=two+words');
    expect(formatRoute({ view: 'documents', ref: 'a', search: 'x', item: 'w' })).toBe('#/documents?ref=a&search=x&item=w');
    const r = { view: 'decisions' as const, project: 'p', mine: false, closed: true, search: 'a&b=c #d', item: 'w' };
    expect(parseHash(formatRoute(r))).toEqual(r);
  });

  test('search is trimmed, and an empty one or one of white space only counts as absent', () => {
    expect(parseHash('#/tasks?search=%20backup%20')).toMatchObject({ search: 'backup' });
    for (const hash of ['#/tasks?search=', '#/tasks?search=%20%20', '#/tasks?search=%09%0A']) expect('search' in parseHash(hash)).toBe(false);
    expect(formatRoute({ view: 'tasks', mine: false, search: ' backup ' })).toBe('#/tasks?search=backup');
    expect(formatRoute({ view: 'tasks', mine: false, search: '' })).toBe('#/tasks');
    expect(formatRoute({ view: 'tasks', mine: false, search: '   ' })).toBe('#/tasks');
  });

  test('itemHref keeps search', () => {
    window.location.hash = '#/tasks?project=alpha&search=backup';
    expect(itemHref('w1')).toBe('#/tasks?project=alpha&search=backup&item=w1');
    window.location.hash = '#/tasks?project=alpha&search=backup&item=w0';
    expect(itemHref('w1')).toBe('#/tasks?project=alpha&search=backup&item=w1');
  });
});

test('the Parked filter has its own key, apart from a custom status named parked (Verdict Check and Rework REQ-09)', () => {
  expect(parseHash('#/tasks?project=alpha&parked=1')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: false, status: undefined, parked: true });
  expect(parseHash('#/tasks?project=alpha&status=parked')).not.toHaveProperty('parked');
  expect(parseHash('#/tasks?project=alpha&status=parked')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: false, status: ['parked'] });
  expect(parseHash('#/tasks?parked=0')).not.toHaveProperty('parked');
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false, parked: true, status: ['parked'] })).toBe('#/tasks?project=alpha&parked=1&status=parked');
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false, parked: false })).toBe('#/tasks?project=alpha');
  const route = parseHash('#/tasks?project=alpha&mine=1&parked=1&status=done&item=w1');
  expect(parseHash(formatRoute(route))).toEqual(route);
});

test('the New PRD form has its own route, with the project it opens with', () => {
  expect(parseHash('#/new-prd')).toEqual({ view: 'new-prd', project: undefined });
  expect(parseHash('#/new-prd?project=alpha')).toEqual({ view: 'new-prd', project: 'alpha' });
  expect(formatRoute({ view: 'new-prd', project: 'a b' })).toBe('#/new-prd?project=a+b');
  expect(formatRoute({ view: 'new-prd' })).toBe('#/new-prd');
  expect(parseHash(formatRoute({ view: 'new-prd', project: 'a b', item: 'w1' }))).toEqual({ view: 'new-prd', project: 'a b', item: 'w1' });
});

test('the new work item form has its own route, with the project it opens with (Write a Story REQ-04)', () => {
  expect(parseHash('#/new-work-item')).toEqual({ view: 'new-work-item', project: undefined });
  expect(parseHash('#/new-work-item?project=alpha')).toEqual({ view: 'new-work-item', project: 'alpha' });
  expect(formatRoute({ view: 'new-work-item', project: 'a b' })).toBe('#/new-work-item?project=a+b');
  expect(formatRoute({ view: 'new-work-item' })).toBe('#/new-work-item');
  expect(parseHash(formatRoute({ view: 'new-work-item', project: 'a b', item: 'w1' }))).toEqual({ view: 'new-work-item', project: 'a b', item: 'w1' });
});

describe('the Features view keeps its parameters in the fragment (Features View REQ-11)', () => {
  test('each parameter survives a round trip through the address, beside search and item', () => {
    const full = { view: 'features' as const, project: 'vertair source', prd: 'p/1', group: 'planned' as const, replaced: true, open: 'k&1', doc: 'd 1', search: 'find me', item: 'w1' };
    expect(parseHash(formatRoute(full))).toEqual(full);
    for (const key of ['project', 'prd', 'group', 'replaced', 'open', 'doc', 'search', 'item'] as const) {
      const one = { view: 'features' as const, [key]: full[key] };
      expect(parseHash(formatRoute(one))).toEqual(one);
    }
    expect(parseHash(formatRoute({ view: 'features', prd: 'none', group: 'delivered' }))).toEqual({ view: 'features', prd: 'none', group: 'delivered' });
    expect(formatRoute(full)).toBe('#/features?project=vertair+source&prd=p%2F1&group=planned&replaced=1&open=k%261&doc=d+1&search=find+me&item=w1');
  });

  test('a parameter at its default is left out', () => {
    expect(formatRoute({ view: 'features' })).toBe('#/features');
    expect(formatRoute({ view: 'features', replaced: false, group: undefined, prd: undefined })).toBe('#/features');
    expect(parseHash('#/features')).toEqual({ view: 'features' });
    expect('replaced' in parseHash('#/features?replaced=0')).toBe(false);
  });

  test('the default group and an unknown group are read as the default, In progress', () => {
    for (const hash of ['#/features?group=in-progress', '#/features?group=done', '#/features?group=']) {
      const route = parseHash(hash);
      expect(route).toEqual({ view: 'features' });
      expect(formatRoute(route)).toBe('#/features');
    }
  });
});

describe('the list of the documents view (Documents by Status REQ-11)', () => {
  test('`list=folders` chooses the folder tree; absent, or any other value, is the list "By status"', () => {
    expect(parseHash('#/documents?list=folders')).toEqual({ view: 'documents', list: 'folders' });
    expect(parseHash('#/documents?ref=git%2Fa&list=folders')).toEqual({ view: 'documents', ref: 'git/a', list: 'folders' });
    expect(parseHash('#/documents?list=status')).toEqual({ view: 'documents' });
    expect(parseHash('#/documents?list=')).toEqual({ view: 'documents' });
    expect(parseHash('#/documents')).not.toHaveProperty('list');
  });

  test('`list` is written also without `ref`, after `ref` and before `search` and `item`', () => {
    expect(formatRoute({ view: 'documents', list: 'folders' })).toBe('#/documents?list=folders');
    expect(formatRoute({ view: 'documents', ref: 'a', list: 'folders', search: 'x', item: 'w' })).toBe('#/documents?ref=a&list=folders&search=x&item=w');
    expect(formatRoute({ view: 'documents', ref: 'a' })).toBe('#/documents?ref=a');
    for (const r of [{ view: 'documents' as const, list: 'folders' as const }, { view: 'documents' as const, ref: 'git/x y.md', list: 'folders' as const }]) {
      expect(parseHash(formatRoute(r))).toEqual(r);
    }
  });
});

test("Ontology's Lifecycle tab is tab=lifecycle, written after node and q; any other value is no tab (R16)", () => {
  expect(parseHash('#/graph?tab=lifecycle')).toEqual({ view: 'graph', node: undefined, q: undefined, tab: 'lifecycle' });
  expect(formatRoute({ view: 'graph', tab: 'lifecycle' })).toBe('#/graph?tab=lifecycle');
  expect(parseHash('#/graph?tab=other')).not.toHaveProperty('tab');
  expect(parseHash('#/graph')).not.toHaveProperty('tab');
  expect(formatRoute(parseHash('#/graph?tab=other'))).toBe('#/graph');
  expect(formatRoute({ view: 'graph', node: 'n', q: 'x', tab: 'lifecycle' })).toBe('#/graph?node=n&q=x&tab=lifecycle');
  expect(parseHash('#/graph?tab=lifecycle&search=x&item=w1')).toEqual({ view: 'graph', node: undefined, q: undefined, tab: 'lifecycle', search: 'x', item: 'w1' });
  expect(formatRoute({ view: 'graph', tab: 'lifecycle', search: 'x', item: 'w1' })).toBe('#/graph?tab=lifecycle&search=x&item=w1');
});
