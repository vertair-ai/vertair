from django.apps import AppConfig


class WorkitemsConfig(AppConfig):
    default_auto_field = 'django.db.models.BigAutoField'
    name = 'workitems'

    def ready(self):
        # Work-item paths REQ-06: every process of Core checks the table of
        # moves at its start, management commands and `collectstatic` in the
        # build of the image included. The check reads only the code, never
        # the database. The import stands here because `moves` imports
        # modules of Core by their dotted names, which needs the apps ready.
        from workitems import moves

        moves.check_table()
