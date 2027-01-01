# Shared Library REQ-03: the stored projects of a document and their history.
# No data step: every record starts with no stored project, so that
# ``library.document_projects.of`` gives each document the answer it had
# before. The database default of ``projects`` keeps an insert of the older
# release, which names no such column, valid.

import django.contrib.postgres.fields
import django.db.models.deletion
import django.utils.timezone
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('artifacts', '0008_chat_read_scope'),
    ]

    operations = [
        migrations.AddField(
            model_name='artifact',
            name='projects',
            field=django.contrib.postgres.fields.ArrayField(base_field=models.TextField(), blank=True, db_default=[], default=list, size=None),
        ),
        migrations.CreateModel(
            name='ArtifactProjectsChange',
            fields=[
                ('id', models.BigAutoField(primary_key=True, serialize=False)),
                ('previous_projects', django.contrib.postgres.fields.ArrayField(base_field=models.TextField(), blank=True, default=list, size=None)),
                ('new_projects', django.contrib.postgres.fields.ArrayField(base_field=models.TextField(), blank=True, default=list, size=None)),
                ('actor', models.TextField()),
                ('changed_at', models.DateTimeField(default=django.utils.timezone.now)),
                ('artifact', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='projects_changes', to='artifacts.artifact')),
            ],
            options={
                'db_table': 'artifact_projects_change',
                'ordering': ['id'],
            },
        ),
    ]
