"""
Pipeline Test Suites REQ-14: the column ``test_run_url`` of a release, the
address of the full test run of its release commit, beside ``preview_url``.
It is added empty and no row changes, so going back drops it and loses only
the addresses written since.
"""

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0029_settles_nothing'),
    ]

    operations = [
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='test_run_url',
            field=models.TextField(blank=True, null=True),
        ),
    ]
