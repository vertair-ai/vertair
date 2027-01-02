# Facts about a Document REQ-02: a document's Document ID and target version,
# and their history. No data step: every record starts with neither fact set,
# and the database defaults keep an insert of the older release, which names
# neither column, valid. The Document ID is unique among the records that have
# one; the empty value is left out of the constraint.

import django.db.models.deletion
import django.utils.timezone
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('artifacts', '0009_document_projects'),
    ]

    operations = [
        migrations.AddField(
            model_name='artifact',
            name='document_identifier',
            field=models.TextField(blank=True, db_default='', default=''),
        ),
        migrations.AddField(
            model_name='artifact',
            name='target_version',
            field=models.TextField(blank=True, db_default='', default=''),
        ),
        migrations.AddConstraint(
            model_name='artifact',
            constraint=models.UniqueConstraint(condition=models.Q(('document_identifier', ''), _negated=True), fields=('document_identifier',), name='uq_artifact_document_identifier'),
        ),
        migrations.CreateModel(
            name='ArtifactFactChange',
            fields=[
                ('id', models.BigAutoField(primary_key=True, serialize=False)),
                ('fact', models.TextField()),
                ('previous_value', models.TextField(blank=True, default='')),
                ('new_value', models.TextField(blank=True, default='')),
                ('actor', models.TextField()),
                ('changed_at', models.DateTimeField(default=django.utils.timezone.now)),
                ('artifact', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='fact_changes', to='artifacts.artifact')),
            ],
            options={
                'db_table': 'artifact_fact_change',
                'ordering': ['id'],
                'constraints': [models.CheckConstraint(condition=models.Q(('fact__in', ('documentIdentifier', 'targetVersion'))), name='ck_artifact_fact_change_fact')],
            },
        ),
    ]
