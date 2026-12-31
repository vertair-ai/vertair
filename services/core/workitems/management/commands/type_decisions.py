"""
`manage.py type_decisions` - Decision and Approval Types REQ-02.

Gives the type `decision` to every work item that has the type `task` and
that a `records` link points to, closed and deleted items and items without
an assignee included, with one history row each, and prints the number of
items it changed. It runs the rule of migration 0028, so it changes nothing
that the migration already changed, and a second run prints 0. The upgrade
runs it once, after the new release is up.
"""

from __future__ import annotations

import importlib

from django.core.management.base import BaseCommand
from django.db import transaction

from workitems.models import WorkItem, WorkItemHistory, WorkItemLink

# The migration's module name starts with a digit, so it is not importable by
# an import statement.
_MIGRATION = 'workitems.migrations.0028_decision_and_approval_types'


class Command(BaseCommand):
    help = 'Give the type decision to every task that a records link points to, and print how many changed.'

    def handle(self, *args, **options):
        rule = importlib.import_module(_MIGRATION).type_earlier_decisions
        with transaction.atomic():
            changed = rule(WorkItem, WorkItemLink, WorkItemHistory)
        self.stdout.write(str(changed))
