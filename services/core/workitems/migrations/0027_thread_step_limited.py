"""
Quota-Aware Dispatch REQ-02: a step can end with the outcome ``limited``.

The check ``ck_thread_step_outcome`` is replaced by one that also allows
``limited``, the fourth word of ``THREAD_STEP_OUTCOMES``. The migration
changes no row: the trigger ``thread_step_end_final`` of migration 0016
refuses any change to an ended step.

A return to an older release leaves this migration in place, as it does with
earlier ones. Reversing it on a database that holds a ``limited`` step fails
when the older check is added again, and, because the migration runs in one
transaction, changes nothing.
"""

from django.db import migrations, models


def outcome_check(outcomes):
    return models.CheckConstraint(
        condition=models.Q(
            models.Q(('ended_at__isnull', True), ('outcome__isnull', True)),
            models.Q(('ended_at__isnull', False), ('outcome__in', outcomes)),
            _connector='OR',
        ),
        name='ck_thread_step_outcome',
    )


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0026_thread_step_tokens'),
    ]

    operations = [
        migrations.RemoveConstraint(
            model_name='threadstep',
            name='ck_thread_step_outcome',
        ),
        migrations.AddConstraint(
            model_name='threadstep',
            constraint=outcome_check(['completed', 'failed', 'cancelled', 'limited']),
        ),
    ]
