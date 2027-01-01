"""
`manage.py send_back_answered_decisions [--apply <decision id>...]` -
decision-status.md REQ-11, decisions from before the upgrade.

Some decisions got an answer before Core knew that an option can settle
nothing. Without ``--apply`` the command prints one line for each decision
that may be such a one, and writes nothing. A decision is on that list when
it is open, its outcome is not ``with-the-asker``, it has an answer that is no
own answer, it has no record, no later decision puts it again, and the
baseline of every one of its record tasks is ``done``. The line holds the id,
the question and the answer, separated by tabs, with line breaks shown as
spaces.

Core does not read the menu, so it cannot tell an answer that settled nothing
from one whose record could not be written. The operator reads the list and
names the first kind with ``--apply``. Each named decision that is on the list
goes back to the asker: its status becomes ``needs-clarification``, with the
actor ``upgrade:decision-status`` and the origin ``Origins.ROLLUP``, and its id
is printed. Each id is one transaction that reads the facts again under the
lock of ``decision_state.lock_with_record_tasks``. Any other id is refused:
its id and the reason are printed to stderr, nothing changes for it, and the
command goes on with the next id and ends with an error.

A decision that went back is ``with-the-asker``, so a second run does not
print it. A decision with a record task that still runs is not printed; the
operator runs the command again when those tasks have ended.
"""

from __future__ import annotations

import re
import uuid

from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from library import decision_state
from library.decisions import OWN_ANSWER_START, WITH_THE_ASKER, _decision_bodies
from workitems import store
from workitems.models import WorkItem
from workitems.write_gate import Origins, WriteGateRejectedError

ACTOR = 'upgrade:decision-status'

_LINE_BREAK = re.compile(r'\r\n|\r|\n')


def _flat(text: str | None) -> str:
    return _LINE_BREAK.sub(' ', text or '')


def _reason(item: WorkItem, tasks: list[WorkItem], body: dict | None) -> str | None:
    """Why this item is not on the list, or None when it is. ``tasks`` are
    all of its record tasks and ``body`` is its body as
    ``_decision_bodies`` reads it."""
    state = decision_state.decision_state(item, tasks)
    if state is None or body is None:
        return 'it is not a decision'
    if state == decision_state.CLOSED:
        return 'the decision is closed'
    if body['record'] is not None:
        return 'the decision has a record'
    if body['rePresentedBy'] is not None:
        return f'a later decision puts it again: {body["rePresentedBy"]}'
    if body['outcome'] == WITH_THE_ASKER:
        return 'the decision went back to the asker'
    if body['answer'] is None:
        return 'the decision has no answer'
    if body['answer']['body'].startswith(OWN_ANSWER_START):
        return 'the answer is an own answer'
    if any(store.work_item_baseline(task) != 'done' for task in tasks):
        return 'a record task of the decision has not ended as done'
    return None


def _line(item: WorkItem, body: dict) -> str:
    return '\t'.join((str(item.id), _flat(item.display_name), _flat(body['answer']['body'])))


class Command(BaseCommand):
    help = ('List the open decisions answered before the upgrade whose answer may have settled nothing, '
            'or, with --apply, send the named ones back to the asker.')

    def add_arguments(self, parser):
        parser.add_argument('--apply', nargs='+', metavar='DECISION_ID',
                            help='Send back each named decision that the list holds, and refuse every other id.')

    def handle(self, *args, **options):
        if options['apply'] is None:
            self._list()
            return
        refused = 0
        for text in options['apply']:
            reason = self._send_back(text)
            if reason is None:
                self.stdout.write(text)
            else:
                refused += 1
                self.stderr.write(f'{text}\t{reason}')
        if refused:
            raise CommandError(f'{refused} of {len(options["apply"])} decision ids were refused; '
                               'nothing changed for them.')

    def _list(self) -> None:
        items = list(decision_state.open_decisions().select_related('assignee_user').order_by('created_at', 'id'))
        bodies = {body['id']: body for body in _decision_bodies(items)} if items else {}
        for item in items:
            body = bodies.get(str(item.id))
            if _reason(item, decision_state.record_tasks(item.id), body) is None:
                self.stdout.write(_line(item, body))

    def _send_back(self, text: str) -> str | None:
        """Send back one decision in its own transaction: None when it went
        back, else the reason it was refused."""
        try:
            decision_id = uuid.UUID(text)
        except ValueError:
            return 'it is not a UUID'
        try:
            with transaction.atomic():
                item, tasks = decision_state.lock_with_record_tasks(decision_id)
                if item is None:
                    return 'no work item has this id'
                bodies = _decision_bodies([item])
                reason = _reason(item, tasks, bodies[0] if bodies else None)
                if reason is None:
                    store.transition_status(item.id, decision_state.SENT_BACK_STATUS, actor=ACTOR,
                                            origin=Origins.ROLLUP)
                return reason
        except (store.ValidationError, WriteGateRejectedError) as err:
            return f'the status could not be changed: {err}'
