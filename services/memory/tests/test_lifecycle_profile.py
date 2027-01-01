"""Lifecycle Profile REQ-01 … REQ-06, REQ-09, REQ-10 and REQ-11, against the
fixtures through V7's loader (``semantics.profile.load``), and Vertair's
profile read through the real ``GET /lifecycle`` route."""

import pytest
from django.test import Client

from lifecycle import views
from semantics import driver, profile
from tests.lifecycle_support import (FIXTURES, built_in_copy, fixture_profile, fixture_text, read_view,
                                     remove_step, serve)
from tests.semantics_support import make_registry

# Vertair's lifecycle, written out from the specification's tables (§4 item 2)
# independently of the Turtle it is checked against.
STEP_2_SECTIONS = ['Product Contract', 'Problem', 'Intended Users', 'Goals', 'Success Measures', 'Non-Goals',
                   'Compatibility and Product Boundaries', 'Release-Wide Acceptance Criteria', 'Risks']
STEP_4_SECTIONS = ['Objective', 'Scope', 'Requirements', 'Implementation Status']
EXPECTED = {
    1: ('Start from a prompt or roadmap item', 'Version', [], [], [], [], None),
    2: ('Draft the PRD', 'Version', ['Major-version PRD'], STEP_2_SECTIONS,
        ['DraftWork', 'AdjudicateWork', 'MechanicalCheckWork'], ['vendor-terms'], None),
    4: ('Draft feature docs', 'Document', ['Feature Specification'], STEP_4_SECTIONS,
        ['DraftWork', 'AdjudicateWork', 'MechanicalCheckWork'], ['source-inventory', 'vendor-terms'], None),
    6: ('Run the Shovel Ready audit until it passes', 'Version', [], [],
        ['AuditPassWork', 'ClaimCheckWork', 'MechanicalCheckWork', 'DraftWork', 'AdjudicateWork'],
        ['decision-contract', 'remediation-sweep', 'spec-consistency'], 'opus'),
    7: ('Draft the build brief', 'Version', ['Build Brief'], [], ['DraftWork', 'AdjudicateWork', 'MechanicalCheckWork'],
        ['brief-ownership'], None),
}
CHECKS = {
    'source-inventory': ('python3 strategy/tools/source-inventory.py',
                         'An edit to a `source-search` block, or a re-pin'),
    'vendor-terms': ('python3 strategy/tools/check-vendor-terms.py',
                     'A new or edited PRD, release brief or feature specification'),
    'decision-contract': ('python3 strategy/tools/check-decision-contract.py',
                          "A decision's resolution text — what a value now means or where it comes from"),
    'remediation-sweep': ('python3 strategy/tools/check-remediation-sweep.py', "A finding's fix"),
    'spec-consistency': ('python3 strategy/tools/check-spec-consistency.py',
                         "run during a pass; its output feeds that pass's findings, not one edit"),
    'brief-ownership': ('python3 strategy/tools/check-brief-ownership.py', 'A new or rebuilt build brief'),
}
# The three gates of Define, written out from the build brief's table: (name, passed, [(failed, returns to)]).
GATES = {
    2: ('PRD approval', 'The person explicitly approves the document.',
        [('The document is revised until approval-blocking questions are resolved.', 2)]),
    4: ('Approval of the feature documents', 'Every feature included in the build is approved.',
        [('Blocking questions stay open, or the features do not fit together.', 4), ('The PRD has a gap.', 2)]),
    7: ('Approval of the build brief', 'The human approves the build brief before any build agents launch.',
        [('The person does not approve it.', 7),
         ('The PRD proves wrong. The audit runs again after its correction.', 2),
         ('A feature document proves wrong. The audit runs again after its correction.', 4)]),
}
# The six rows Core seeds as its valid types (Document Declarations REQ-08).
CORE_SEEDED_TYPES = {'Major-version PRD', 'Feature Specification', 'Build Brief', 'Test Plan', 'Squash list',
                     'Doc-vs-Code Audit'}


# --- REQ-06: Vertair's lifecycle ---------------------------------------------------

def test_vertairs_profile_serves_its_lifecycle_through_the_route():
    steps = read_view(Client())['steps']
    assert [s['order'] for s in steps] == [1, 2, 4, 6, 7]       # no step 3, 5 or 8
    for step in steps:
        label, per, produces, sections, work, checks, model = EXPECTED[step['order']]
        assert (step['label'], step['storiesPer'], step['produces'], step['requiredSections'], step['work'],
                [c['label'] for c in step['checks']], step['model']) == (label, per, produces, sections, work,
                                                                         checks, model)
        assert step['iri'] == f'urn:vertair:ontology:lifecycleStep{step["order"]}'
        for check in step['checks']:
            assert (check['invocation'], check['comment']) == CHECKS[check['label']]
    assert [s['order'] for s in steps if s['model']] == [6]
    produced = {name for s in steps for name in s['produces']}
    assert produced <= CORE_SEEDED_TYPES


def test_the_six_checks_are_each_declared_once_at_their_steps():
    steps = read_view(Client())['steps']
    declared = [c['label'] for s in steps for c in s['checks']]
    assert sorted(set(declared)) == sorted(CHECKS)
    assert declared.count('vendor-terms') == 2 and len(declared) == 7


def test_vertairs_profile_loads_with_none_of_r1_to_r8_firing():
    loaded = profile.load(profile.BUILT_IN)
    assert loaded.files == ('ontology.ttl', 'recognition.ttl', 'shapes.ttl', 'standard-terms.ttl')


# --- The gates of Define (requirements R19 to R22, acceptance A8) ---------------------

def _gate_summary(gate):
    return (gate['name'], gate['decidedBy'], gate['passed'],
            [(f['text'], f['returnsTo']['order']) for f in gate['failures']])


def test_steps_2_4_and_7_each_have_their_one_gate_and_the_others_none():
    steps = {s['order']: s for s in read_view(Client())['steps']}
    for order, step in steps.items():
        if order not in GATES:
            assert step['gates'] == [], order
            continue
        name, passed, failures = GATES[order]
        assert [_gate_summary(g) for g in step['gates']] == [(name, 'A person', passed, failures)]
        for failure in step['gates'][0]['failures']:
            target = steps[failure['returnsTo']['order']]
            assert failure['returnsTo'] == {'iri': target['iri'], 'order': target['order'], 'label': target['label']}
            assert failure['words'] == f"Returns to {target['label']}."


def test_each_return_of_the_shipped_profile_names_a_declared_step_and_the_gates_have_1_2_and_3_failures():
    from semantics.vocabulary import LIFECYCLE_RETURNS_TO, LIFECYCLE_STEP, RDF_TYPE
    triples = profile.load(profile.BUILT_IN).triples
    declared = {t.subject for t in triples if t.predicate == RDF_TYPE and t.object == LIFECYCLE_STEP}
    returns = [t.object for t in triples if t.predicate == LIFECYCLE_RETURNS_TO]
    assert len(returns) == 6 and set(returns) <= declared
    gates = [g for s in read_view(Client())['steps'] for g in s['gates']]
    assert [len(g['failures']) for g in gates] == [1, 2, 3]


def test_a_gate_returning_to_an_unknown_step_is_left_out_and_every_step_is_answered(tmp_path, monkeypatch):
    steps = read_view(serve(monkeypatch, fixture_profile(tmp_path, 'gate_unknown_return')))['steps']
    assert [(s['label'], s['gates']) for s in steps] == [('First', []), ('Second', [])]


def test_a_changed_failure_text_or_return_step_changes_the_answer(tmp_path, monkeypatch):
    text_copy = built_in_copy(tmp_path, 'text')
    path = text_copy / 'ontology.ttl'
    path.write_text(path.read_text().replace('"The PRD has a gap."', '"The PRD misses a part."'))
    step = {s['order']: s for s in read_view(serve(monkeypatch, text_copy))['steps']}[4]
    assert step['gates'][0]['failures'][1]['text'] == 'The PRD misses a part.'

    return_copy = built_in_copy(tmp_path, 'return')
    path = return_copy / 'ontology.ttl'
    old = '    aig:failedWhen "The PRD has a gap." ;\n    aig:returnsTo aig:lifecycleStep2 .'
    assert old in path.read_text()
    path.write_text(path.read_text().replace(old, old.replace('lifecycleStep2', 'lifecycleStep1')))
    failure = {s['order']: s for s in read_view(serve(monkeypatch, return_copy))['steps']}[4]['gates'][0]['failures'][1]
    assert failure['returnsTo']['order'] == 1
    assert failure['words'] == 'Returns to Start from a prompt or roadmap item.'


def test_a_further_failure_without_its_return_step_is_refused_by_r8(tmp_path):
    directory = built_in_copy(tmp_path)
    path = directory / 'ontology.ttl'
    old = '    aig:failedWhen "The PRD has a gap." ;\n    aig:returnsTo aig:lifecycleStep2 .'
    assert old in path.read_text()
    path.write_text(path.read_text().replace(old, '    aig:failedWhen "The PRD has a gap." .'))
    with pytest.raises(profile.ProfileRefused) as caught:
        profile.load(directory)
    problems = caught.value.problems
    assert [p.construct.split()[0] for p in problems] == ['R8'], problems
    assert problems[0].file == 'ontology.ttl' and 'aig:returnsTo' in problems[0].reason


# --- REQ-01: no second location -----------------------------------------------------

def test_a_profile_with_no_lifecycle_loads_and_its_view_has_no_steps(tmp_path, monkeypatch):
    client = serve(monkeypatch, fixture_profile(tmp_path, 'no_lifecycle'))
    assert read_view(client) == {'steps': []}


def test_no_setting_names_a_profile_or_lifecycle_location(settings):
    names = [name for name in dir(settings) if name.isupper()]
    assert not [n for n in names if 'PROFILE' in n or 'LIFECYCLE' in n or 'ONTOLOGY' in n]


# --- REQ-02: a fixed vocabulary ------------------------------------------------------

def test_two_profiles_differing_only_in_their_lifecycle_each_serve_their_own(tmp_path, monkeypatch):
    first = read_view(serve(monkeypatch, fixture_profile(tmp_path, 'orders_4_2_7')))
    second = read_view(serve(monkeypatch, fixture_profile(tmp_path, 'other_steps')))
    assert [s['label'] for s in first['steps']] == ['Early', 'Middle', 'Late']
    assert [s['label'] for s in second['steps']] == ['Only step']
    assert second['steps'][0]['work'] == ['DraftWork']


# --- REQ-03: steps --------------------------------------------------------------------

def test_steps_are_listed_in_ascending_order_whatever_the_file_order(tmp_path, monkeypatch):
    assert [s['order'] for s in read_view(serve(monkeypatch, fixture_profile(tmp_path, 'orders_4_2_7')))['steps']] \
        == [2, 4, 7]


def test_a_model_is_carried_unchanged(tmp_path, monkeypatch):
    steps = read_view(serve(monkeypatch, fixture_profile(tmp_path, 'orders_4_2_7')))['steps']
    assert [s['model'] for s in steps] == ['x', None, None]


# --- REQ-04: a step names the type it produces -----------------------------------------

def test_a_step_carries_the_produced_name_and_sections_and_nothing_of_core(tmp_path, monkeypatch):
    step = read_view(serve(monkeypatch, fixture_profile(tmp_path, 'orders_4_2_7')))['steps'][0]
    assert step['produces'] == ['Feature Specification']
    assert step['requiredSections'] == ['Objective', 'Scope']
    assert not {'template', 'type', 'status', 'documentType'} & set(step)


def test_no_profile_file_declares_a_document_type_template_or_status():
    for path in profile.BUILT_IN.glob('*.ttl'):
        text = path.read_text()
        for seeded in ('TEMPLATE-', 'Squash list', 'Doc-vs-Code Audit', 'Ready for Audit'):
            assert seeded not in text, (path.name, seeded)


# --- REQ-05: validated whole or not at all -----------------------------------------------

REFUSED = [
    ('r1_duplicate_order', 'R1', 'already the order of another step'),
    ('r2_document_without_produces', 'R2', 'needs aig:produces'),
    ('r3_empty_produces', 'R3', 'empty string'),
    ('r4_check_without_mechanical_work', 'R4', 'no aig:MechanicalCheckWork'),
    ('r5_empty_model', 'R5', 'empty string'),
    ('r6_invocation_on_step', 'R6', 'not of a step'),
    ('r7_blank_step', 'R7', 'blank node'),
    ('r8_gate_without_failure', 'R8', 'has no failure'),
]


@pytest.mark.parametrize('name, rule, reason', REFUSED)
def test_each_rule_refuses_its_fixture_with_rule_file_line_and_reason(tmp_path, name, rule, reason):
    directory = fixture_profile(tmp_path, name)
    with pytest.raises(profile.ProfileRefused) as caught:
        profile.load(directory)
    problems = caught.value.problems
    assert [p.construct.split()[0] for p in problems] == [rule]       # exactly the one rule
    problem = problems[0]
    assert problem.file == 'lifecycle.ttl' and reason in problem.reason
    line = fixture_text(name).split('\n')[problem.line - 1]
    assert line.strip() != '' and line.strip()[0] != '#'               # a real line of the file
    assert str(problem).startswith(f'lifecycle.ttl:{problem.line}: {rule} ')


@pytest.mark.parametrize('name, rule, reason', REFUSED)
def test_nothing_is_derived_from_a_refused_lifecycle_profile(tmp_path, name, rule, reason):
    store = tmp_path / 'store'
    with pytest.raises(profile.ProfileRefused):
        driver.open_store(store, fixture_profile(tmp_path, name), make_registry())
    assert not store.exists()


def _lifecycle_with(tmp_path, body):
    from tests.semantics_support import BASE, write_profile
    head = '@prefix aig: <urn:vertair:ontology:> .\n@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n'
    return write_profile(tmp_path / 'p', ontology=BASE, lifecycle=head + body)


STEP = 'aig:s a aig:LifecycleStep ; aig:order 1 ; aig:storiesPer aig:Version'
GATE = 'aig:g rdfs:label "G" ; aig:decidedBy "A person" ; aig:passedWhen "P" ; aig:failedWhen "F" ; aig:returnsTo aig:s'
GATED = f'{STEP} ; aig:gate aig:g .\n'


@pytest.mark.parametrize('body, rule', [
    # R1: an order that is not a positive integer, or absent
    ('aig:s a aig:LifecycleStep ; aig:order 0 ; aig:storiesPer aig:Version .', 'R1'),
    ('aig:s a aig:LifecycleStep ; aig:order -3 ; aig:storiesPer aig:Version .', 'R1'),
    ('aig:s a aig:LifecycleStep ; aig:order "2" ; aig:storiesPer aig:Version .', 'R1'),
    ('aig:s a aig:LifecycleStep ; aig:order 2.5 ; aig:storiesPer aig:Version .', 'R1'),
    ('aig:s a aig:LifecycleStep ; aig:storiesPer aig:Version .', 'R1'),
    # R2: no storiesPer
    ('aig:s a aig:LifecycleStep ; aig:order 1 .', 'R2'),
    # R3: an empty required section, and a required section with no produces
    (f'{STEP} ; aig:produces "T" ; aig:requiredSection "" .', 'R3'),
    (f'{STEP} ; aig:requiredSection "Scope" .', 'R3'),
    # R4: a work value outside the five
    (f'{STEP} ; aig:work aig:BuildWork .', 'R4'),
    (f'{STEP} ; aig:work "DraftWork" .', 'R4'),
    # R5: an empty invocation
    (f'{STEP} ; aig:check aig:c ; aig:work aig:MechanicalCheckWork .\naig:c aig:invocation "" .', 'R5'),
    # R6: a property on a subject the table does not list, or with a value it does not list
    ('aig:t aig:order 3 .', 'R6'),
    ('aig:t aig:model "x" .', 'R6'),
    (f'{STEP} ; aig:model 5 .', 'R6'),
    (f'{STEP} ; aig:produces 7 .', 'R6'),
    ('aig:s a aig:LifecycleStep ; aig:order 1 ; aig:storiesPer aig:Elsewhere .', 'R6'),
    (f'{STEP} ; aig:model "a" , "b" .', 'R6'),
    (f'{STEP} ; aig:check "lint" ; aig:work aig:MechanicalCheckWork .', 'R6'),
    ('aig:t aig:invocation 4 .', 'R6'),
    # R6: a gate on a subject that is no step, or a literal as a step's gate
    ('aig:t aig:gate aig:g .', 'R6'),
    (f'{STEP} ; aig:gate "G" .', 'R6'),
    # R8: a gate without its name or one of its four properties, with two values or an empty string for one
    (GATED + 'aig:g aig:decidedBy "A person" ; aig:passedWhen "P" ; aig:failedWhen "F" ; aig:returnsTo aig:s .',
     'R8'),
    (GATED + 'aig:g rdfs:label "G" ; aig:passedWhen "P" ; aig:failedWhen "F" ; aig:returnsTo aig:s .', 'R8'),
    (GATED + 'aig:g rdfs:label "G" ; aig:decidedBy "A person" ; aig:failedWhen "F" ; aig:returnsTo aig:s .', 'R8'),
    (GATED + 'aig:g rdfs:label "G" ; aig:decidedBy "A person" ; aig:passedWhen "P" ; aig:returnsTo aig:s .', 'R8'),
    (GATED + 'aig:g rdfs:label "G" ; aig:decidedBy "A person" ; aig:passedWhen "P" ; aig:failedWhen "F" .', 'R8'),
    (GATED + f'{GATE} ; aig:decidedBy "Another person" .', 'R8'),
    (GATED + f'{GATE} ; aig:returnsTo aig:t .', 'R8'),
    (GATED + 'aig:g rdfs:label "G" ; aig:decidedBy "" ; aig:passedWhen "P" ; aig:failedWhen "F" ; '
     'aig:returnsTo aig:s .', 'R8'),
    # R8: a literal as a return step or a further failure
    (GATED + 'aig:g rdfs:label "G" ; aig:decidedBy "A" ; aig:passedWhen "P" ; aig:failedWhen "F" ; aig:returnsTo "s" .',
     'R8'),
    (GATED + f'{GATE} ; aig:otherFailure "f" .', 'R8'),
    # R8: a further failure without its text or its return step, or with two texts
    (GATED + f'{GATE} ; aig:otherFailure aig:f .\naig:f aig:returnsTo aig:s .', 'R8'),
    (GATED + f'{GATE} ; aig:otherFailure aig:f .\naig:f aig:failedWhen "F2" .', 'R8'),
    (GATED + f'{GATE} ; aig:otherFailure aig:f .\naig:f aig:failedWhen "F2" , "F3" ; aig:returnsTo aig:s .', 'R8'),
    # R8: a gate property on a step or on a named check
    (f'{STEP} ; aig:failedWhen "F" .', 'R8'),
    (f'{STEP} ; aig:check aig:c ; aig:work aig:MechanicalCheckWork .\naig:c aig:invocation "x" ; aig:returnsTo aig:s .',
     'R8'),
])
def test_each_breach_is_refused_under_the_rule_that_names_it(tmp_path, body, rule):
    with pytest.raises(profile.ProfileRefused) as caught:
        profile.load(_lifecycle_with(tmp_path, body))
    assert rule in {p.construct.split()[0] for p in caught.value.problems}, caught.value.problems


@pytest.mark.parametrize('body', [
    # A complete gate and a complete further failure that nothing names: no read shows them.
    f'{STEP} .\n{GATE} .\naig:f aig:failedWhen "F2" ; aig:returnsTo aig:s .',
    # A return to a step that does not exist: the profile loads, and the read leaves the gate out.
    f'{GATED}{GATE} ; aig:otherFailure aig:f .\naig:f aig:failedWhen "F2" ; aig:returnsTo aig:gone .',
])
def test_an_unnamed_gate_and_a_return_to_an_unknown_step_are_no_refusal(tmp_path, body):
    profile.load(_lifecycle_with(tmp_path, body))


def test_a_step_with_document_stories_and_no_produced_type_is_refused(tmp_path):
    with pytest.raises(profile.ProfileRefused) as caught:
        profile.load(fixture_profile(tmp_path, 'r2_document_without_produces'))
    assert caught.value.problems[0].construct.startswith('R2')


# --- REQ-09: a change keeps existing data ------------------------------------------------

def test_a_removed_step_and_a_renamed_label_change_only_the_view(tmp_path, monkeypatch):
    before = read_view(Client())['steps']
    directory = built_in_copy(tmp_path)
    remove_step(directory, 4)
    path = directory / 'ontology.ttl'
    path.write_text(path.read_text().replace('"Draft the PRD"', '"Write the PRD"'))
    after = read_view(serve(monkeypatch, directory))['steps']
    assert [s['order'] for s in after] == [1, 2, 6, 7]
    assert {s['iri'] for s in after} <= {s['iri'] for s in before}      # no step is renamed in identity
    renamed = {s['order']: s for s in after}[2]
    assert renamed['label'] == 'Write the PRD' and renamed['iri'] == 'urn:vertair:ontology:lifecycleStep2'
    unchanged = {s['order']: s for s in before}
    without_gates = (lambda step: {k: v for k, v in step.items() if k != 'gates'})
    for step in after:
        if step['order'] != 2:
            assert without_gates(step) == without_gates(unchanged[step['order']])
    # A failure of the build brief's gate returns to the removed step 4, so the read leaves that gate out.
    assert {s['order']: s for s in after}[7]['gates'] == []
    assert [f['words'] for f in renamed['gates'][0]['failures']] == ['Returns to Write the PRD.']


# --- REQ-10: the lifecycle changes only with Vertair's profile -----------------------------

def test_a_copy_without_step_4_loads_and_a_step_8_added_to_it_is_listed(tmp_path, monkeypatch):
    directory = built_in_copy(tmp_path)
    remove_step(directory, 4)
    assert [s['order'] for s in read_view(serve(monkeypatch, directory))['steps']] == [1, 2, 6, 7]
    body = fixture_text('step8_added').split('\n', 2)[2]               # the fixture's statements
    with open(directory / 'ontology.ttl', 'a') as handle:
        handle.write('\n' + body)
    steps = read_view(serve(monkeypatch, directory))['steps']
    assert [s['order'] for s in steps] == [1, 2, 6, 7, 8]
    assert steps[-1]['produces'] == ['Test Plan']


def test_a_copy_that_breaks_a_rule_is_refused(tmp_path):
    directory = built_in_copy(tmp_path)
    path = directory / 'ontology.ttl'
    path.write_text(path.read_text().replace('aig:order 4 ;', 'aig:order 2 ;'))
    with pytest.raises(profile.ProfileRefused) as caught:
        profile.load(directory)
    assert caught.value.problems[0].construct.startswith('R1')


def test_no_route_loads_replaces_or_extends_the_lifecycle():
    from lifecycle import profile as lifecycle_profile_view
    from memory import urls
    routes = [str(p.pattern) for p in urls.urlpatterns]
    assert routes.count('lifecycle') == 1
    assert [r for r in routes if 'profile' in r] == ['profile']   # the read-only view, the one route naming the profile
    named = [p for p in urls.urlpatterns if 'profile' in str(p.pattern)]
    assert [p.callback for p in named] == [lifecycle_profile_view.profile]


def test_the_lifecycle_view_names_no_profile_location_in_its_arguments():
    import inspect
    assert list(inspect.signature(views.lifecycle).parameters) == ['request']
    assert list(inspect.signature(views.built_in).parameters) == []
