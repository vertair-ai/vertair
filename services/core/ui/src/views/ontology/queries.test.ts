import { neighboursQuery, nodeQuery, PAGE_SIZE, sourcesQuery } from './queries';

const SPEC = 'urn:vertair:artifact:0a1b2c3d-0000-4000-8000-000000000001';

/** Ontology View REQ-04: "Every query the view sends carries a LIMIT ... the paged read orders by IRI." */
describe('the queries the ontology view sends', () => {
  const every = [
    nodeQuery(SPEC),
    neighboursQuery(SPEC, 0),
    neighboursQuery(SPEC, 50),
    sourcesQuery({ subject: SPEC, property: 'urn:vertair:ontology:title' }),
    sourcesQuery({ subject: SPEC, property: 'urn:vertair:ontology:cites', object: SPEC }),
  ];

  it.each(every.map((q) => [q.split('\n')[0], q]))('%s ends with a LIMIT', (_, q) => {
    expect(q).toMatch(/\nLIMIT \d+\n$/);
  });

  it('reads one page of neighbours, ordered by neighbour IRI, at the offset asked', () => {
    const q = neighboursQuery(SPEC, 25);
    expect(q).toContain(`LIMIT ${PAGE_SIZE}\n        OFFSET 25`);
    expect(q.match(/ORDER BY \?neighbour \?property \?direction \?category/g)).toHaveLength(2);
    expect(q).toContain('COUNT(*) AS ?total');
  });

  it('refuses an offset that is no page', () => {
    expect(() => neighboursQuery(SPEC, -1)).toThrow('Not a page offset');
    expect(() => neighboursQuery(SPEC, 1.5)).toThrow('Not a page offset');
  });

  it('refuses an IRI that holds a character an IRI may not', () => {
    expect(nodeQuery(SPEC)).toContain(`VALUES ?focus { <${SPEC}> }`);
    for (const bad of ['', 'a b', 'a>b', 'a<b', 'a"b', 'a{b', 'a\\b', 'a\nb']) {
      expect(() => nodeQuery(bad)).toThrow('Not an IRI');
      expect(() => sourcesQuery({ subject: SPEC, property: bad })).toThrow('Not an IRI');
    }
    expect(() => nodeQuery('x> } DROP ALL { <y')).toThrow('Not an IRI');
  });
});
