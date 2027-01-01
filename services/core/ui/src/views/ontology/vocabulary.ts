// Names for the vocabulary's IRIs: a prefixed name for display, the profile's label where it gives one, and a node's
// most specific classes (Ontology View REQ-06).
import type { Profile } from '../../platform/semantics';

const PREFIXES: [string, string][] = [
  ['aig', 'urn:vertair:ontology:'],
  ['rdf', 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'],
  ['rdfs', 'http://www.w3.org/2000/01/rdf-schema#'],
  ['owl', 'http://www.w3.org/2002/07/owl#'],
  ['dcterms', 'http://purl.org/dc/terms/'],
  ['skos', 'http://www.w3.org/2004/02/skos/core#'],
  ['xsd', 'http://www.w3.org/2001/XMLSchema#'],
];

/** `aig:WorkItem` for `urn:vertair:ontology:WorkItem`; an IRI under no known prefix is shown whole. */
export function compact(iri: string): string {
  for (const [prefix, ns] of PREFIXES) if (iri.startsWith(ns) && iri.length > ns.length) return `${prefix}:${iri.slice(ns.length)}`;
  return iri;
}

/** The profile's label for a class or property, else its prefixed name. */
export function termLabel(profile: Profile | null, iri: string): string {
  const term = profile?.classes.find((c) => c.iri === iri) ?? profile?.properties.find((p) => p.iri === iri);
  return term?.label ?? compact(iri);
}

/** The node's most specific types: those no other of its types is a subclass of. */
export function primaryTypes(profile: Profile | null, types: string[]): string[] {
  if (profile === null) return types;
  const parents = new Map(profile.classes.map((c) => [c.iri, c.subClassOf]));
  const above = new Set<string>();
  const climb = (iri: string, seen: Set<string>) => {
    for (const p of parents.get(iri) ?? []) {
      if (seen.has(p)) continue;
      seen.add(p);
      above.add(p);
      climb(p, seen);
    }
  };
  for (const t of types) climb(t, new Set([t]));
  const most = types.filter((t) => !above.has(t));
  return most.length === 0 ? types : most;
}
