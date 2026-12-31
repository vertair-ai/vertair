"""
Decision and Approval Types REQ-02 and REQ-03.

REQ-03: the table ``work_item_approval``, one row per approval, with its
check constraints and a trigger. The trigger refuses every delete, every
update of a row that already has an outcome, and every update that changes a
column other than the four of the answer (``outcome``, ``answered_by``,
``answered_at``, ``sentence``), whichever role connects and whichever code
path tries, in the pattern of migration 0023. TRUNCATE fires no row trigger,
so the test suite's table cleanup is unaffected.

REQ-02: every work item that has the type ``task`` and that a ``records``
link points to gets the type ``decision``, closed and deleted items and items
without an assignee included. Each changed item gets one history row (field
``type``, ``task`` to ``decision``, actor ``system``). Only the column
``type`` is written, by a queryset update, so ``updated_at`` stays as it is;
the trigger of migration 0010 renews ``change_xid``. The rule asks for the
type ``task``, so a second run changes nothing and writes no row. The command
``type_decisions`` runs this same rule (``type_earlier_decisions``).

Going back sets both types, ``decision`` and ``approval``, back to ``task``
and drops the trigger, its function and the table. The history rows stay,
because that table is append-only.
"""

import django.db.models.deletion
import django.utils.timezone
from django.db import migrations, models

RECORDS_LINK_TYPE = 'records'
TASK_TYPE = 'task'
DECISION_TYPE = 'decision'
APPROVAL_TYPE = 'approval'
SYSTEM_ACTOR = 'system'

# Every column but the answer's. An update may change none of them.
FIXED_COLUMNS = (
    'work_item_id', 'artifact_id', 'document_path', 'commit', 'sha256', 'allows', 'does_not_allow',
    'requested_by', 'requested_at',
)

CREATE_APPROVAL_GUARD_SQL = """
CREATE OR REPLACE FUNCTION reject_work_item_approval_mutation()
RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION '% is append-only: DELETE is not permitted', TG_TABLE_NAME;
    END IF;
    IF OLD.outcome IS NOT NULL THEN
        RAISE EXCEPTION '% is append-only: an answered approval cannot be changed', TG_TABLE_NAME;
    END IF;
    IF """ + '\n       OR '.join(f'NEW."{column}" IS DISTINCT FROM OLD."{column}"' for column in FIXED_COLUMNS) + """ THEN
        RAISE EXCEPTION '% is append-only: only the answer of an approval can be written', TG_TABLE_NAME;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER work_item_approval_append_only
    BEFORE UPDATE OR DELETE ON work_item_approval
    FOR EACH ROW EXECUTE FUNCTION reject_work_item_approval_mutation();
"""

DROP_APPROVAL_GUARD_SQL = """
DROP TRIGGER IF EXISTS work_item_approval_append_only ON work_item_approval;
DROP FUNCTION IF EXISTS reject_work_item_approval_mutation();
"""


def type_earlier_decisions(WorkItem, WorkItemLink, WorkItemHistory) -> int:
    """REQ-02's rule, given the three models: the migration passes its
    historical ones, the command ``type_decisions`` the app's own. Returns
    the number of items it changed. The caller holds a transaction.

    ``_base_manager`` reads every row, a deleted item's included."""
    items = WorkItem._base_manager
    targets = WorkItemLink._base_manager.filter(link_type=RECORDS_LINK_TYPE).values('to_work_item_id')
    ids = list(items.select_for_update().filter(id__in=targets, type=TASK_TYPE)
               .order_by('id').values_list('id', flat=True))
    if not ids:
        return 0
    changed = items.filter(id__in=ids, type=TASK_TYPE).update(type=DECISION_TYPE)
    now = django.utils.timezone.now()
    WorkItemHistory._base_manager.bulk_create([
        WorkItemHistory(work_item_id=item_id, field='type', old_value=TASK_TYPE, new_value=DECISION_TYPE,
                        actor=SYSTEM_ACTOR, occurred_at=now)
        for item_id in ids
    ])
    return changed


def forward(apps, schema_editor):
    type_earlier_decisions(
        apps.get_model('workitems', 'WorkItem'),
        apps.get_model('workitems', 'WorkItemLink'),
        apps.get_model('workitems', 'WorkItemHistory'),
    )


def backward(apps, schema_editor):
    WorkItem = apps.get_model('workitems', 'WorkItem')
    WorkItem._base_manager.filter(type__in=[DECISION_TYPE, APPROVAL_TYPE]).update(type=TASK_TYPE)


class Migration(migrations.Migration):

    dependencies = [
        ('artifacts', '0007_governing_prd'),
        ('workitems', '0027_thread_step_limited'),
    ]

    operations = [
        migrations.CreateModel(
            name='WorkItemApproval',
            fields=[
                ('work_item', models.OneToOneField(db_column='work_item_id', on_delete=django.db.models.deletion.PROTECT, primary_key=True, related_name='approval_record', serialize=False, to='workitems.workitem')),
                ('document_path', models.TextField()),
                ('commit', models.TextField()),
                ('sha256', models.TextField()),
                ('allows', models.TextField()),
                ('does_not_allow', models.TextField()),
                ('requested_by', models.TextField()),
                ('requested_at', models.DateTimeField(default=django.utils.timezone.now)),
                ('outcome', models.TextField(blank=True, null=True)),
                ('answered_by', models.TextField(blank=True, null=True)),
                ('answered_at', models.DateTimeField(blank=True, null=True)),
                ('sentence', models.TextField(blank=True, null=True)),
                ('artifact', models.ForeignKey(db_column='artifact_id', on_delete=django.db.models.deletion.PROTECT, related_name='+', to='artifacts.artifact')),
            ],
            options={
                'db_table': 'work_item_approval',
                'constraints': [
                    models.CheckConstraint(
                        condition=models.Q(outcome__isnull=True) | models.Q(outcome__in=['approved', 'sent-back']),
                        name='ck_work_item_approval_outcome',
                    ),
                    models.CheckConstraint(
                        condition=(models.Q(outcome__isnull=True, answered_by__isnull=True,
                                            answered_at__isnull=True, sentence__isnull=True)
                                   | models.Q(outcome__isnull=False, answered_by__isnull=False,
                                              answered_at__isnull=False)),
                        name='ck_work_item_approval_answer',
                    ),
                    models.CheckConstraint(
                        condition=(models.Q(outcome='sent-back', sentence__isnull=False)
                                   | ((models.Q(outcome__isnull=True) | models.Q(outcome='approved'))
                                      & models.Q(sentence__isnull=True))),
                        name='ck_work_item_approval_sentence',
                    ),
                    models.CheckConstraint(condition=models.Q(allows__regex='\\S'),
                                           name='ck_work_item_approval_allows'),
                    models.CheckConstraint(condition=models.Q(does_not_allow__regex='\\S'),
                                           name='ck_work_item_approval_does_not_allow'),
                ],
            },
        ),
        migrations.RunSQL(sql=CREATE_APPROVAL_GUARD_SQL, reverse_sql=DROP_APPROVAL_GUARD_SQL),
        migrations.RunPython(forward, backward),
    ]
