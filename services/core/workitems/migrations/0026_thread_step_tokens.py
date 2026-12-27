"""
Build Cost Telemetry REQ-02: a step's token counts. The column is nullable
and has no default in the database, so an older Core that goes back to this
database still inserts a step, and every step recorded before it reads as
unknown. Going back drops it.

The migration writes no row: the trigger ``thread_step_end_final`` of
migration 0016 refuses any change to an ended step.
"""

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0025_release_cut'),
    ]

    operations = [
        migrations.AddField(
            model_name='threadstep',
            name='tokens',
            field=models.JSONField(blank=True, null=True),
        ),
    ]
