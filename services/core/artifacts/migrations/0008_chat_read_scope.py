# Chat on Every Page REQ-09: the scope check widens to admit ``read``, which
# only the ``chat`` class carries. No credential that exists is given it; a
# chat started after the upgrade is issued it (``credentials.issue``).
#
# The way back first takes ``read`` off every credential of the class
# ``chat``, so that a live chat's row meets the older check, and then sets
# that check. The credentials of agents are not touched.

from django.db import migrations, models

STRIP_READ_FROM_CHAT_CREDENTIALS = (
    "UPDATE library_credential SET scopes = array_remove(scopes, 'read') WHERE class = 'chat'"
)


class Migration(migrations.Migration):

    dependencies = [
        ('artifacts', '0007_governing_prd'),
    ]

    # Backwards, the operations run last to first: the update, then the new
    # check comes off, then the older one goes back on.
    operations = [
        migrations.RemoveConstraint(
            model_name='librarycredential',
            name='ck_library_credential_scopes',
        ),
        migrations.AddConstraint(
            model_name='librarycredential',
            constraint=models.CheckConstraint(check=models.Q(('scopes__contained_by', ['merge', 'read', 'register', 'status'])), name='ck_library_credential_scopes'),
        ),
        migrations.RunSQL(migrations.RunSQL.noop, reverse_sql=STRIP_READ_FROM_CHAT_CREDENTIALS),
    ]
