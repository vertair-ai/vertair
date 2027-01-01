"""
decision-status.md REQ-01: the column ``settles_nothing``, the numbers of the
options of a decision that settle nothing. It is added empty and no row
changes, so going back drops it and loses only marks written since.
"""

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0028_decision_and_approval_types'),
    ]

    operations = [
        migrations.AddField(
            model_name='workitem',
            name='settles_nothing',
            field=models.JSONField(blank=True, editable=False, null=True),
        ),
    ]
