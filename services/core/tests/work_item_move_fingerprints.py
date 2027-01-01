"""
The fingerprints of the conditions' functions (work-item paths REQ-11, "A
changed condition"). Not collected by pytest (``python_files = test_*.py``).

`FINGERPRINTS` maps the dotted name of each function that a condition in
`workitems/moves.py` names to the SHA-256 of that function's source text.
`test_work_item_moves.py` compares each value with the code of today. When a
function changes, read the sentence of its condition and of each row that
names it, correct them where needed, and renew the values with

    python3 services/core/tests/work_item_move_fingerprints.py

which prints the present value of every function. This module imports only
the standard library, so the script runs without Django.
"""

from __future__ import annotations

import ast
import hashlib
import importlib.util
import sys
from pathlib import Path

CORE = Path(__file__).resolve().parent.parent
COMMAND = 'python3 services/core/tests/work_item_move_fingerprints.py'

FINGERPRINTS = {
    'workitems.store._assert_story_fields_present': 'ad25f9a25a493df7584140a2cbac96a5ec7a06feed53fd928280b1a9186996e6',
    'workitems.store._validate_transition': '5075f857f0080fb3d5425884d72a36391f0fc5992a6152da1da2637d0ab84934',
    'workitems.store._unblock_dependents': 'dcdb1d39134770aa9401a3edb6172bdc3d57082d6885cb105f7caf44d6dc3b6a',
    'workitems.acceptance.done_refusal': 'b0117d0b03058abdd32a5d20936e8ad61685e8813c0982b9ba8c934c3377d49c',
    'workitems.audit_story.done_refusal': '6e8244403690e225783d4bd18d587bc7eff18adf3f527e97ddf0e474c1e825ba',
    'workitems.release_approval.transition_refusal': 'a652b100b600492469d263d7ab0bdf40778048e3fb7f322ead0fde9b768a6a9d',
    'workitems.acceptance.accept_story': '99b66e5624b0d70a5839bebe7465a62c9f64b94e3044be4811476fe657f01397',
    'workitems.release_approval.approve': '4da98d5549c417620f8013c18c043a5237ae5751f2eccc724759634226755850',
    'library.decisions.done': 'b5d680f6e9d6371b8b390844d2ade382a95a5f1e67a380aae006397666b6ec8d',
    'workitems.store._recompute_parent_rollup': '225d0e6ca1896a4e372ec4cae90adfead7c52d76fba82c521ed74798b08dac16',
    'workitems.story_gate.after_done': '651c74064304359725fd8ba3f886b9cc8111703af4f2aaf609f77b2a5a760fd1',
    'workitems.beta_deployment.apply_beta_deployment_to_work_item': '34c8735f478aa6313186247ceb9f1fd97c029be90906edec2294f7d6b6eab7bb',
    'workitems.parking.resume': 'd8a26780885725d07bad3e202050edae12d12f792fe03284323d5195423a7e6a',
    'workitems.parking.unpark': 'd023b7701b76d1e2ee74732b1a24b2c763bf0769da4097d61df35f027e6e92a1',
    'workitems.release_check.run_again': 'a9174c0c9baee4327090869b7ed31a0968b1c4b7816e2c7f33b09133dd3f9977',
    'library.decision_state.done_refusal': 'ac77b58809cf9d672b8e2e17833ebf70d95f30523185c701c210084a1151f711',
}


def _source_file(module_name: str) -> Path:
    """The source file of a module of Core, found under services/core."""
    base = CORE.joinpath(*module_name.split('.'))
    for candidate in (base.with_suffix('.py'), base / '__init__.py'):
        if candidate.is_file():
            return candidate
    raise LookupError(f'no source file for the module "{module_name}" under {CORE}')


def fingerprint(dotted: str) -> str:
    """The SHA-256 of the text of the named top-level function, as
    `ast.get_source_segment` gives it."""
    module_name, _, function_name = dotted.rpartition('.')
    source = _source_file(module_name).read_text(encoding='utf-8')
    for node in ast.parse(source).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == function_name:
            text = ast.get_source_segment(source, node)
            return hashlib.sha256(text.encode('utf-8')).hexdigest()
    raise LookupError(f'no top-level function "{function_name}" in the module "{module_name}"')


def load_moves():
    """`workitems/moves.py` loaded from its file, without Django and without
    the package `workitems`."""
    name = '_work_item_moves_for_fingerprints'
    spec = importlib.util.spec_from_file_location(name, CORE / 'workitems' / 'moves.py')
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module  # dataclasses look the module up by its name.
    spec.loader.exec_module(module)
    return module


def functions(conditions) -> list:
    """Every function of every condition, once each, in the order of the
    table."""
    names = []
    for condition in conditions:
        for dotted in condition.functions:
            if dotted not in names:
                names.append(dotted)
    return names


def main() -> None:
    print('FINGERPRINTS = {')
    for dotted in functions(load_moves().CONDITIONS):
        print(f"    '{dotted}': '{fingerprint(dotted)}',")
    print('}')


if __name__ == '__main__':
    main()
