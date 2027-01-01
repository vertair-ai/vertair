"""The lifecycle steps of a loaded profile (Lifecycle Profile REQ-02, REQ-03,
REQ-04, REQ-07).

``read`` turns the lifecycle declarations of a profile that loaded whole into
plain data. Load-time validation (R1 to R8) is ``semantics.profile``'s, so
every step it meets here already has its order, its ``aig:storiesPer`` and
well-formed values, and every gate its name, texts and return steps. A gate
one of whose failures returns to a step the profile does not declare is left
out of its step, and the read still answers (requirement R22). The result is computed from the profile alone: not from
the derived store and not from Core. A produced type name is carried as
written; Memory never resolves it against Core's valid types (Escalation E-3).
It carries no document type, template, status, history or commit (REQ-08).
"""

from pyoxigraph import NamedNode

from semantics import vocabulary as v

_RDFS_LABEL = NamedNode(v.RDFS + 'label')
_RDFS_COMMENT = NamedNode(v.RDFS + 'comment')


def _local(term) -> str:
    return term.value[len(v.AIG):]


def read(triples) -> dict:
    by_subject: dict = {}
    for t in triples:
        by_subject.setdefault(t.subject, []).append(t)

    def objects(node, predicate):
        return [t.object for t in by_subject.get(node, ()) if t.predicate == predicate]

    def text(node, predicate):
        found = objects(node, predicate)
        return found[0].value if found else None

    def check(node):
        return {'iri': node.value if isinstance(node, NamedNode) else None,
                'label': text(node, _RDFS_LABEL),
                'comment': text(node, _RDFS_COMMENT),
                'invocation': text(node, v.LIFECYCLE_INVOCATION)}

    step_nodes = [t.subject for t in triples if t.predicate == v.RDF_TYPE and t.object == v.LIFECYCLE_STEP]
    targets = {node: {'iri': node.value if isinstance(node, NamedNode) else None,
                      'order': int(objects(node, v.LIFECYCLE_ORDER)[0].value),
                      'label': text(node, _RDFS_LABEL)} for node in step_nodes}

    def failure(node):
        target = objects(node, v.LIFECYCLE_RETURNS_TO)[0]
        if target not in targets:
            return None
        returns_to = dict(targets[target])
        return {'text': text(node, v.LIFECYCLE_FAILED_WHEN), 'returnsTo': returns_to,
                'words': f"Returns to {returns_to['label']}."}

    def gate(node):
        failures = [failure(f) for f in [node, *objects(node, v.LIFECYCLE_OTHER_FAILURE)]]
        if any(f is None for f in failures):
            return None
        return {'name': text(node, _RDFS_LABEL), 'decidedBy': text(node, v.LIFECYCLE_DECIDED_BY),
                'passed': text(node, v.LIFECYCLE_PASSED_WHEN), 'failures': failures}

    steps = []
    for node in dict.fromkeys(step_nodes):
        gates = [gate(g) for g in objects(node, v.LIFECYCLE_GATE)]
        steps.append({
            'iri': node.value if isinstance(node, NamedNode) else None,
            'order': int(objects(node, v.LIFECYCLE_ORDER)[0].value),
            'label': text(node, _RDFS_LABEL),
            'storiesPer': _local(objects(node, v.LIFECYCLE_STORIES_PER)[0]),
            'produces': [o.value for o in objects(node, v.LIFECYCLE_PRODUCES)],
            'requiredSections': [o.value for o in objects(node, v.LIFECYCLE_REQUIRED_SECTION)],
            'work': [_local(o) for o in objects(node, v.LIFECYCLE_WORK)],
            'checks': [check(o) for o in objects(node, v.LIFECYCLE_CHECK)],
            'model': text(node, v.LIFECYCLE_MODEL),
            'gates': [g for g in gates if g is not None],
        })
    return {'steps': sorted(steps, key=lambda step: step['order'])}
