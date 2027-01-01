import { PROFILE } from './ontologyFixture';
import { AIG } from './queries';
import { compact, primaryTypes, termLabel } from './vocabulary';

describe('the vocabulary helpers (Ontology View REQ-06)', () => {
  it('names an IRI by its prefix, and the profile by its label', () => {
    expect(compact(`${AIG}WorkItem`)).toBe('aig:WorkItem');
    expect(compact('http://purl.org/dc/terms/title')).toBe('dcterms:title');
    expect(compact('urn:other:x')).toBe('urn:other:x');
    expect(termLabel(PROFILE, `${AIG}WorkItem`)).toBe('work item');
    expect(termLabel(PROFILE, `${AIG}cites`)).toBe('cites');
    expect(termLabel(null, `${AIG}cites`)).toBe('aig:cites');
  });

  it("draws a node by its most specific class", () => {
    expect(primaryTypes(PROFILE, [`${AIG}Document`, `${AIG}SpecificationDocument`])).toEqual([`${AIG}SpecificationDocument`]);
    expect(primaryTypes(null, [`${AIG}Document`])).toEqual([`${AIG}Document`]);
  });
});
