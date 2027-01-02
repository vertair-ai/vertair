"""
The artifact record — artifact-ingress.md REQ-01.

Identity, plus the document metadata (v7.0 Document Declarations REQ-04,
REQ-05, REQ-08): a type from ``DocumentType``, a status and its history, the
latest-commit field, and supersession links. Nothing is derived from the
file's content (PRD §8, "custody without interpretation"); every metadata
field is set through ``apply_metadata``, by a person, an agent or Core
itself, as the caller's class allows (Definition Work Tracking REQ-10).

Tables live in the same Postgres instance as canonical work items so the
work-item side's "does this artifact id resolve" check is a local read
(spec §4), but they are this app's own tables — ``artifact`` and
``artifact_access_log``, not ``work_item_*``.
"""

from __future__ import annotations

import uuid

from django.contrib.postgres.fields import ArrayField
from django.db import IntegrityError, models, transaction
from django.db.models import Q
from django.utils import timezone

from . import storage


# REQ-08: the only specification types. The CheckConstraint below
# (ck_document_type_specification_fixed) makes the database refuse any row
# whose flag disagrees with this list, so no row gains or loses the flag.
PRD_TYPE = 'Major-version PRD'
FEATURE_TYPE = 'Feature Specification'
SPECIFICATION_TYPE_NAMES = (PRD_TYPE, FEATURE_TYPE)

# REQ-05's six statuses, enforced by ck_artifact_status.
STATUS_CHOICES = [
    ('Draft', 'Draft'),
    ('WIP', 'WIP'),
    ('Ready for Audit', 'Ready for Audit'),
    ('Audited', 'Audited'),
    ('In Progress', 'In Progress'),
    ('Delivered', 'Delivered'),
]
STATUS_VALUES = [value for value, _label in STATUS_CHOICES]

# Where a record's file came from (Agent Document Access §4, "Compatibility"):
# an upload through the admin, an agent's registration (REQ-05), or a merge to
# the library's git portion (REQ-17). Enforced by ck_artifact_source.
SOURCE_UPLOAD = 'upload'
SOURCE_AGENT = 'agent'
SOURCE_GIT = 'git'
SOURCE_CHOICES = [(SOURCE_UPLOAD, 'upload'), (SOURCE_AGENT, 'agent'), (SOURCE_GIT, 'git')]
SOURCE_VALUES = [value for value, _label in SOURCE_CHOICES]


class DocumentType(models.Model):
    """One row of Core's table of valid document types (REQ-08).

    The name is the key, so an artifact's type column holds the name and
    a type row a document names cannot be removed (the foreign key is
    ``PROTECT`` in the ORM and a plain constraint in the database). A new
    type is a new row; its specification flag is never set by hand: the
    check constraint fixes the flag to the two names above.
    """

    name = models.TextField(primary_key=True)
    template = models.TextField()
    is_specification = models.BooleanField(default=False)

    class Meta:
        db_table = 'document_type'
        constraints = [
            models.CheckConstraint(
                check=Q(is_specification=True, name__in=SPECIFICATION_TYPE_NAMES)
                | (Q(is_specification=False) & ~Q(name__in=SPECIFICATION_TYPE_NAMES)),
                name='ck_document_type_specification_fixed',
            ),
        ]
        ordering = ['name']

    def __str__(self) -> str:
        return self.name


# Facts about a Document REQ-02: the constraint that keeps a Document ID on one
# record only. ``apply_metadata`` turns its refusal into ``DOCUMENT_ID_IN_USE``.
UQ_DOCUMENT_IDENTIFIER = 'uq_artifact_document_identifier'


class Artifact(models.Model):
    """One uploaded file.

    ``file`` is a ``FileField`` whose ``name`` IS the recorded path
    (``db_column='path'``) — one column, so a record and the storage layer
    can never hold two different answers to "where is it". The bytes are
    never copied into the database: REQ-02 makes the file on the volume
    the only authoritative copy.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)

    # upload_to ignores the client-supplied filename entirely (REQ-05);
    # the path is derived from `id` alone. See artifacts/storage.py.
    file = models.FileField(
        db_column='path', upload_to=storage.upload_to, storage=storage.artifact_storage, max_length=255,
    )

    # Verbatim, opaque, never parsed and never a path component (REQ-05).
    # blank=True so an upload needs nothing supplied alongside the file
    # (REQ-01); the admin fills it from the uploaded file when it is left
    # empty.
    original_filename = models.TextField(blank=True)

    # Who brought the file in: the authenticated admin user for an upload,
    # ``<agentId>:<sessionId>`` for an agent's registration (Agent Document
    # Access REQ-05), the merge's actor for a merged file (REQ-17).
    uploaded_by = models.TextField()

    created_at = models.DateTimeField(default=timezone.now)
    # Moves on re-upload (REQ-04); untouched by an in-place edit on the
    # volume, which the platform does not observe (REQ-06).
    updated_at = models.DateTimeField(default=timezone.now)

    # REQ-08: one value from the valid-types table, or none. The foreign key
    # is the database's refusal of any other value. Setting it never touches
    # ``updated_at``: V6 reads that as moving only on a re-upload.
    document_type = models.ForeignKey(
        DocumentType, null=True, blank=True, on_delete=models.PROTECT, db_column='document_type',
        related_name='artifacts',
    )
    # REQ-05: empty until first set; only a specification type has one
    # (``apply_metadata`` refuses otherwise and clears it on a retype).
    status = models.TextField(null=True, blank=True, choices=STATUS_CHOICES)
    # REQ-05: the most recent commit that changed the document. Set by the
    # platform component that commits a change to the document; no v7.0
    # component does, so it stays empty.
    latest_commit = models.TextField(null=True, blank=True)
    # Agent Document Access §4: ``upload``, ``agent`` or ``git``. The database
    # default (``db_default``) is what keeps an insert that names no source,
    # such as a row written before this column existed, an ``upload``.
    source = models.TextField(choices=SOURCE_CHOICES, default=SOURCE_UPLOAD, db_default=SOURCE_UPLOAD)
    # Governing PRD Link REQ-01: the Major-version PRD a Feature Specification
    # belongs to. ``ck_artifact_governing_prd`` refuses a link on any other
    # record; a check constraint cannot read the linked row, so its type is
    # checked in code with that row locked (``lock_records``, ``require_prd``).
    governing_prd = models.ForeignKey(
        'self', null=True, blank=True, on_delete=models.PROTECT, related_name='governed_specifications',
        verbose_name='governing PRD',
    )
    # Shared Library REQ-03: the projects of a PRD, in their order, the first
    # holding the PRD's tasks; or the one project of a specification under a
    # shared PRD. Empty for every other record. ``library.document_projects.of``
    # is the only reader of what it means; ``apply_metadata`` is its only
    # writer. The database default (``db_default``) keeps an insert of an
    # older release, which names no such column, valid.
    projects = ArrayField(models.TextField(), default=list, blank=True, db_default=[])
    # Facts about a Document REQ-02: the Document ID, one word of at most 100
    # characters that no two records share (``uq_artifact_document_identifier``,
    # which leaves the empty value out), and the target version, one line of
    # at most 200. Both are optional and empty means unset; ``clean_fact``
    # judges a value and ``apply_metadata`` is the only writer. The database
    # defaults keep an insert that names neither column valid.
    document_identifier = models.TextField(default='', blank=True, db_default='')
    target_version = models.TextField(default='', blank=True, db_default='')

    class Meta:
        db_table = 'artifact'
        indexes = [
            models.Index(fields=['created_at'], name='idx_artifact_created'),
        ]
        constraints = [
            models.CheckConstraint(
                check=Q(status__isnull=True) | Q(status__in=STATUS_VALUES), name='ck_artifact_status',
            ),
            models.CheckConstraint(check=Q(source__in=SOURCE_VALUES), name='ck_artifact_source'),
            # The type is tested for NULL on its own: a check that evaluates to
            # NULL passes, so an untyped record would otherwise hold a link.
            models.CheckConstraint(
                check=Q(governing_prd__isnull=True) | Q(document_type__isnull=False, document_type=FEATURE_TYPE),
                name='ck_artifact_governing_prd',
            ),
            models.UniqueConstraint(
                fields=['document_identifier'], condition=~Q(document_identifier=''),
                name=UQ_DOCUMENT_IDENTIFIER,
            ),
        ]

    @property
    def path(self) -> str:
        """The recorded storage-relative path."""
        return self.file.name

    def __str__(self) -> str:
        return f'{self.id} ({self.original_filename or "unnamed"})'


class ArtifactAccessLog(models.Model):
    """Retrieval is a read, and internal-work-item-service.md REQ-04
    requires read access to be "recorded in the service's own API/access
    logs, not in Streams".

    A table of this app's own rather than a row in ``workitems``'
    ``access_log``: that table's subject column is ``work_item_id``, and an
    artifact id is not a work-item id. Same shape, same purpose, truthful
    column. (Generalizing ``access_log``'s subject column so both can share
    it is proposed to the track that owns ``workitems/``.)
    """

    id = models.BigAutoField(primary_key=True)
    occurred_at = models.DateTimeField(default=timezone.now)
    operation = models.TextField()
    # Nullable: a read of an id that resolves to nothing is still a read,
    # and is still recorded.
    artifact_id = models.UUIDField(null=True, blank=True)
    actor = models.TextField(null=True, blank=True)

    class Meta:
        db_table = 'artifact_access_log'
        indexes = [
            models.Index(fields=['occurred_at'], name='idx_artifact_access_occurred'),
        ]

    def __str__(self) -> str:
        return f'{self.operation} @ {self.occurred_at}'


class ArtifactStatusChange(models.Model):
    """One change of an artifact's status: who, when, and the previous value
    (REQ-05). A retype that clears the status writes one of these too."""

    id = models.BigAutoField(primary_key=True)
    artifact = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='status_changes')
    previous_status = models.TextField(null=True, blank=True)
    new_status = models.TextField(null=True, blank=True)
    # A person's name, or an agent as ``<agentId>:<sessionId>``.
    actor = models.TextField()
    changed_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'artifact_status_change'
        ordering = ['id']

    def __str__(self) -> str:
        return f'{self.artifact_id}: {self.previous_status} -> {self.new_status}'


class ArtifactGoverningPrdChange(models.Model):
    """One change of a Feature Specification's governing PRD: who, when, and
    the PRD before and after, either of them empty (Governing PRD Link
    REQ-02). The first setting is a change from empty."""

    id = models.BigAutoField(primary_key=True)
    artifact = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='governing_prd_changes')
    previous_prd = models.ForeignKey(Artifact, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    new_prd = models.ForeignKey(Artifact, null=True, blank=True, on_delete=models.PROTECT, related_name='+')
    # A person's name, or an agent as ``<agentId>:<sessionId>``.
    actor = models.TextField()
    changed_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'artifact_governing_prd_change'
        ordering = ['id']

    def __str__(self) -> str:
        return f'{self.artifact_id}: {self.previous_prd_id} -> {self.new_prd_id}'


class ArtifactProjectsChange(models.Model):
    """One change of a document's stored projects: who, when, and the list
    before and after, either of them empty (Shared Library REQ-03), in the
    form of ``ArtifactGoverningPrdChange``."""

    id = models.BigAutoField(primary_key=True)
    artifact = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='projects_changes')
    previous_projects = ArrayField(models.TextField(), default=list, blank=True)
    new_projects = ArrayField(models.TextField(), default=list, blank=True)
    # A person's name, or an agent as ``<agentId>:<sessionId>``.
    actor = models.TextField()
    changed_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'artifact_projects_change'
        ordering = ['id']

    def __str__(self) -> str:
        return f'{self.artifact_id}: {self.previous_projects} -> {self.new_projects}'


# Facts about a Document REQ-02: the facts ``ArtifactFactChange`` records, by
# the names ``artifact_metadata`` and the metadata event give them.
FACT_DOCUMENT_IDENTIFIER = 'documentIdentifier'
FACT_TARGET_VERSION = 'targetVersion'
FACT_NAMES = (FACT_DOCUMENT_IDENTIFIER, FACT_TARGET_VERSION)


class ArtifactFactChange(models.Model):
    """One change of a document's Document ID or target version: which fact,
    who, when, and the value before and after, either of them empty (Facts
    about a Document REQ-02), in the form of ``ArtifactGoverningPrdChange``.
    The first setting is a change from empty, a clearing a change to empty."""

    id = models.BigAutoField(primary_key=True)
    artifact = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='fact_changes')
    fact = models.TextField()
    previous_value = models.TextField(blank=True, default='')
    new_value = models.TextField(blank=True, default='')
    # A person's name, or an agent as ``<agentId>:<sessionId>``.
    actor = models.TextField()
    changed_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'artifact_fact_change'
        ordering = ['id']
        constraints = [
            models.CheckConstraint(check=Q(fact__in=FACT_NAMES), name='ck_artifact_fact_change_fact'),
        ]

    def __str__(self) -> str:
        return f'{self.artifact_id}: {self.fact} {self.previous_value!r} -> {self.new_value!r}'


class ArtifactSupersession(models.Model):
    """A link from the artifact that supersedes to the one it supersedes
    (REQ-04), with its actor and the time it was added. A document is
    superseded when a link names it; ``Superseded`` is not a status."""

    id = models.BigAutoField(primary_key=True)
    superseding = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='supersedes_links')
    superseded = models.ForeignKey(Artifact, on_delete=models.PROTECT, related_name='superseded_by_links')
    actor = models.TextField()
    added_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = 'artifact_supersession'
        ordering = ['id']

    def __str__(self) -> str:
        return f'{self.superseding_id} supersedes {self.superseded_id}'


# Agent Document Access REQ-03, REQ-04: the library credential classes and
# the scopes each class carries. ``service`` and the scopes ``content``,
# ``list`` and ``person`` were removed by V8 decision 21; no class names a
# person.
CREDENTIAL_CLASS_AGENT = 'agent'
# Chat Panel REQ-05: the credential Core issues a chat session when the
# session starts, named ``library-chat``, with ``merge``, ``status`` and
# ``read`` only. It lives only while its session's live key exists
# (``library.chat``).
CREDENTIAL_CLASS_CHAT = 'chat'
SCOPE_REGISTER = 'register'
SCOPE_STATUS = 'status'
SCOPE_MERGE = 'merge'
# Chat on Every Page REQ-09: GET, as the chat's person, on a view that names
# it (``library.auth``). Only the ``chat`` class carries it.
SCOPE_READ = 'read'
CLASS_SCOPES = {CREDENTIAL_CLASS_AGENT: [SCOPE_REGISTER, SCOPE_STATUS, SCOPE_MERGE],
                CREDENTIAL_CLASS_CHAT: [SCOPE_MERGE, SCOPE_STATUS, SCOPE_READ]}
ALL_SCOPES = sorted({scope for scopes in CLASS_SCOPES.values() for scope in scopes})


class LibraryCredential(models.Model):
    """One caller's credential for the library's calls (REQ-03).

    Only the SHA-256 of the token is kept: ``ck_library_credential_token_hash``
    makes the database refuse any ``token_hash`` that is not 64 lowercase hex
    digits, so a token itself cannot be stored here. The scope list is the
    row's own, filled from the class when issued; every call is authorized by
    it (REQ-04). ``ck_library_credential_scopes`` keeps it inside the known
    scopes, and ``ck_library_credential_class`` the class inside the classes.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    credential_class = models.TextField(db_column='class')
    # For class ``agent``: an id an installed module offers, checked when issued
    # and again at every use.
    name = models.TextField()
    scopes = ArrayField(models.TextField())
    token_hash = models.TextField(unique=True)
    issued_at = models.DateTimeField(default=timezone.now)
    revoked_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'library_credential'
        constraints = [
            models.CheckConstraint(check=Q(credential_class__in=list(CLASS_SCOPES)),
                                   name='ck_library_credential_class'),
            models.CheckConstraint(check=Q(scopes__contained_by=ALL_SCOPES), name='ck_library_credential_scopes'),
            models.CheckConstraint(check=Q(token_hash__regex=r'^[0-9a-f]{64}$'),
                                   name='ck_library_credential_token_hash'),
        ]

    def __str__(self) -> str:
        return f'{self.credential_class} {self.name} ({self.id})'


# Definition Work Tracking REQ-10: who is calling the status call. The class
# is passed in by each caller; ``apply_metadata`` never infers it from the
# actor string. A person is Core's session (the library API, or the admin
# login on Core's status call); an agent is a credential with the ``status``
# scope; Core is Core's own reconciler.
CALLER_PERSON = 'person'
CALLER_AGENT = 'agent'
CALLER_CORE = 'core'

# REQ-10's table: the statuses each caller class may set. A person is never in
# Delivered's row (Definition Work Tracking REQ-10). An agent is in it, but
# only with a ``taskId`` naming its delivery-check task (REQ-17,
# ``artifacts.delivered``); the row is the class's, the task is the call's.
# No HTTP route passes ``CALLER_CORE``. Core's row is reached only by Core's
# own callers: In Progress by ``artifacts.in_progress.set_in_progress``,
# which only a person's start of a feature calls, Audited and the
# return of an Audited document to Ready for Audit by ``artifacts.audited``
# (REQ-15), and Delivered by ``artifacts.delivered_fill``, which the fill
# of Features View REQ-06 calls. The set of values is the ladder,
# ``STATUS_VALUES``.
STATUS_DELIVERED = 'Delivered'
SETTABLE_BY_CALLER = {
    CALLER_PERSON: frozenset({'Draft', 'WIP', 'Ready for Audit'}),
    CALLER_AGENT: frozenset({'Draft', 'WIP', 'Ready for Audit', STATUS_DELIVERED}),
    CALLER_CORE: frozenset({'Draft', 'WIP', 'In Progress', 'Audited', 'Ready for Audit', STATUS_DELIVERED}),
}
# Documents by Status REQ-03: Core's row also holds Draft and WIP, for the
# header fill (``artifacts.header_fill``). The rows of a person and an agent
# do not change, so neither can set Audited.

# Documents by Status REQ-04: the status a new specification starts with.
STATUS_DRAFT = 'Draft'

# REQ-09 and REQ-10's refusal codes: the ``error`` value of the response.
ERROR_STATUS_NOT_ON_LADDER = 'status-not-on-ladder'
ERROR_NO_STATUSES_FOR_TYPE = 'no-statuses-for-type'
ERROR_STATUS_NOT_SETTABLE_BY_CALLER = 'status-not-settable-by-caller'
# Definition Work Tracking REQ-17: a Delivered call whose basis has an
# artifact with no linked work item, or a linked work item not ``done`` (409).
ERROR_DELIVERED_CONDITION_NOT_MET = 'delivered-condition-not-met'
# Definition Work Tracking REQ-15: an Audited set for a document whose latest
# commit is not the one the pass read (``artifacts.audited``).
ERROR_DOCUMENT_CHANGED_SINCE_PASS = 'document-changed-since-pass'


class MetadataRefused(ValueError):
    """The metadata call refused the request; nothing was written.

    ``code`` is one of REQ-09's and REQ-10's refusal codes when the refusal
    is one of theirs (the response's ``error`` is then the code), else
    ``None``. ``http_status`` is the status the caller answers with."""

    def __init__(self, message: str, *, code: str | None = None, http_status: int = 400):
        super().__init__(message)
        self.code = code
        self.http_status = http_status


UNSET = object()

# Governing PRD Link REQ-03 to REQ-06: the reasons a link is refused, in words.
# ``error`` carries them as they are; they are not codes.
PRD_REQUIRED = 'a Feature Specification must name its governing PRD'
PRD_ONLY_FOR_FEATURE = 'only a Feature Specification has a governing PRD'
PRD_NOT_EMPTIED = "a Feature Specification's governing PRD can be changed but not removed"
PRD_NO_RECORD = 'the PRD named is not a document in the library'
PRD_WRONG_TYPE = f'the document named is not a {PRD_TYPE}'


def _uuid(value) -> uuid.UUID:
    """A record id as the type ``lock_records`` keys its records by."""
    return value if isinstance(value, uuid.UUID) else uuid.UUID(str(value))


def lock_records(ids) -> dict:
    """The records with these ids, by id, each row locked until the
    transaction ends. One order, the id's, for every caller, so two calls that
    each take a specification and a PRD wait for each other and never
    deadlock. The lock leaves the key free (``no_key``): a history row that
    names one of these records as its earlier PRD does not wait for it.

    The type is not joined here. A query that waited for a retype to commit
    returns the new row with the join it made before the wait, so the new
    type would read as none. ``document_type`` is read after the lock."""
    rows = (Artifact.objects.select_for_update(no_key=True)
            .filter(pk__in={i for i in ids if i is not None}).order_by('pk'))
    return {row.pk: row for row in rows}


def require_prd(prd: Artifact | None) -> Artifact:
    """``prd``, when it is a record a specification may link; else the
    refusal. The caller holds the row's lock (REQ-01)."""
    if prd is None:
        raise MetadataRefused(PRD_NO_RECORD)
    if prd.document_type_id != PRD_TYPE:
        raise MetadataRefused(PRD_WRONG_TYPE)
    return prd


def check_governing_prd(artifact: Artifact, new_type: str | None, governing_prd, records: dict) -> Artifact | None:
    """The PRD ``artifact`` links once it has the type ``new_type`` (its
    present one when it is not retyped), or the refusal (REQ-05, REQ-06).
    ``governing_prd`` is the id the call names, ``None``, or ``UNSET``;
    ``records`` is ``lock_records`` of the two. ``artifact`` still has the
    type it had."""
    retyped = new_type != artifact.document_type_id
    if retyped and artifact.document_type_id == PRD_TYPE:
        governed = Artifact.objects.filter(governing_prd_id=artifact.pk).count()
        if governed:
            raise MetadataRefused(
                f'this PRD governs {governed} Feature Specification{"" if governed == 1 else "s"}; '
                'change their governing PRD first', http_status=409)
    if new_type != FEATURE_TYPE:
        if governing_prd is not UNSET:
            raise MetadataRefused(PRD_ONLY_FOR_FEATURE)
        return None
    if governing_prd is UNSET:
        if retyped:
            raise MetadataRefused(PRD_REQUIRED)
        return artifact.governing_prd
    if governing_prd is None:
        raise MetadataRefused(PRD_REQUIRED if retyped else PRD_NOT_EMPTIED)
    if governing_prd == artifact.pk:
        raise MetadataRefused(PRD_WRONG_TYPE)
    return require_prd(records.get(governing_prd))


def record_governing_prd(artifact: Artifact, *, previous: Artifact | None, new: Artifact | None, actor: str,
                         changed_at) -> None:
    """One history row for a change of the link (REQ-02), in the caller's
    transaction."""
    ArtifactGoverningPrdChange.objects.create(artifact=artifact, previous_prd=previous, new_prd=new, actor=actor,
                                              changed_at=changed_at)


def record_projects(artifact: Artifact, *, previous, new, actor: str, changed_at) -> None:
    """One history row for a change of the stored projects (Shared Library
    REQ-03), in the caller's transaction."""
    ArtifactProjectsChange.objects.create(artifact=artifact, previous_projects=list(previous or ()),
                                          new_projects=list(new or ()), actor=actor, changed_at=changed_at)


# Facts about a Document REQ-02: the refusals of a Document ID and a target
# version, and their limits.
ERROR_DOCUMENT_ID_INVALID = 'DOCUMENT_ID_INVALID'
ERROR_TARGET_VERSION_INVALID = 'TARGET_VERSION_INVALID'
ERROR_DOCUMENT_ID_IN_USE = 'DOCUMENT_ID_IN_USE'
DOCUMENT_ID_MAX_LENGTH = 100
TARGET_VERSION_MAX_LENGTH = 200
DOCUMENT_ID_INVALID = 'A Document ID is one word without spaces, at most 100 characters.'
TARGET_VERSION_INVALID = 'A target version is one line of at most 200 characters.'


def clean_fact(name: str, value) -> str:
    """The value to store for the fact ``name`` (``documentIdentifier`` or
    ``targetVersion``): ``value`` without the spaces at both ends, and the
    empty string for ``None`` or an empty value, which clears the fact (Facts
    about a Document REQ-02, REQ-05). A Document ID is one word of at most 100
    characters, a target version one line of at most 200; any other value, and
    one that is not a string, raises ``MetadataRefused`` (400)."""
    if name == FACT_DOCUMENT_IDENTIFIER:
        code, message, limit = ERROR_DOCUMENT_ID_INVALID, DOCUMENT_ID_INVALID, DOCUMENT_ID_MAX_LENGTH
    elif name == FACT_TARGET_VERSION:
        code, message, limit = ERROR_TARGET_VERSION_INVALID, TARGET_VERSION_INVALID, TARGET_VERSION_MAX_LENGTH
    else:
        raise ValueError(f'unknown fact {name!r}')
    if value is None:
        return ''
    if not isinstance(value, str):
        raise MetadataRefused(message, code=code)
    value = value.strip()
    if len(value) > limit:
        raise MetadataRefused(message, code=code)
    if name == FACT_DOCUMENT_IDENTIFIER and any(char.isspace() for char in value):
        raise MetadataRefused(message, code=code)
    if name == FACT_TARGET_VERSION and len(value.splitlines()) > 1:
        raise MetadataRefused(message, code=code)
    return value


def _holder_of(value: str, besides) -> Artifact | None:
    if not value:
        return None
    query = Artifact.objects.filter(document_identifier=value)
    if besides is not None:
        query = query.exclude(pk=besides)
    return query.order_by('pk').first()


def document_id_holder(value: str, *, besides=None) -> Artifact | None:
    """The other record whose Document ID is ``value``, or ``None``: none when
    ``value`` is empty, since any number of records have no Document ID.
    ``besides`` is the id of the record asking, which is never its own
    other."""
    return _holder_of(value, besides)


def _document_id_in_use(value: str, holder: Artifact | None) -> MetadataRefused:
    """Facts about a Document REQ-02: the refusal of a used Document ID, naming
    the document that has it: its path, or for a document outside Git its
    original filename, when it has one."""
    name = 'another document'
    if holder is not None:
        name = holder.path
        if holder.source != SOURCE_GIT and holder.original_filename:
            name = holder.original_filename
    return MetadataRefused(f'The Document ID {value} is already used by {name}.', code=ERROR_DOCUMENT_ID_IN_USE,
                           http_status=409)


def _violates_document_identifier(err: IntegrityError) -> bool:
    diag = getattr(err.__cause__, 'diag', None)
    constraint = getattr(diag, 'constraint_name', None)
    return constraint == UQ_DOCUMENT_IDENTIFIER or (constraint is None and UQ_DOCUMENT_IDENTIFIER in str(err))


def record_fact(artifact: Artifact, *, fact: str, previous: str, new: str, actor: str, changed_at) -> None:
    """One history row for a change of a Document ID or a target version
    (Facts about a Document REQ-02), in the caller's transaction."""
    ArtifactFactChange.objects.create(artifact=artifact, fact=fact, previous_value=previous or '',
                                      new_value=new or '', actor=actor, changed_at=changed_at)


# Shared Library REQ-03 and REQ-05: the refusals of a change of the projects.
ERROR_PROJECTS_NOT_ALLOWED = 'PROJECTS_NOT_ALLOWED'
ERROR_PROJECT_REQUIRED = 'PROJECT_REQUIRED'
ERROR_UNKNOWN_PROJECT = 'UNKNOWN_PROJECT'
ERROR_PROJECT_IN_USE = 'PROJECT_IN_USE'
PROJECTS_ONLY_FOR_PRD_OR_FEATURE = f'only a {PRD_TYPE} or a {FEATURE_TYPE} has projects'
PRD_NEEDS_A_PROJECT = f'a {PRD_TYPE} belongs to at least one project'


def _lock_for_metadata(artifact_id, governing_prd, *, with_specifications) -> dict:
    """``lock_records`` of everything the call judges, in one call: the
    document, its present PRD, the PRD the call names and, when
    ``with_specifications(record)`` is true, the specifications of the
    document. The set is read without a lock first, so it is read again
    under the locks; when it changed, the savepoint is rolled back, which
    frees the locks, and the new set is locked with one call. No lock is
    ever added to ones already held (Shared Library REQ-03)."""
    named = None if governing_prd is UNSET else governing_prd
    while True:
        peek = Artifact.objects.filter(pk=artifact_id).first()
        if peek is None:
            return {}
        specs = _specification_ids(artifact_id) if with_specifications(peek) else set()
        wanted = {artifact_id, peek.governing_prd_id, named} | specs
        savepoint = transaction.savepoint()
        records = lock_records(wanted)
        artifact = records.get(artifact_id)
        again = _specification_ids(artifact_id) if artifact is not None and with_specifications(artifact) else set()
        if artifact is None or (artifact.governing_prd_id == peek.governing_prd_id and again == specs):
            transaction.savepoint_commit(savepoint)
            return records
        transaction.savepoint_rollback(savepoint)


def _specification_ids(prd_id) -> set:
    return set(Artifact.objects.filter(governing_prd_id=prd_id).values_list('pk', flat=True))


def _as_it_will_be(artifact: Artifact, *, type_name, prd, projects) -> Artifact:
    """An unsaved copy of ``artifact`` with the type, PRD and stored
    projects it will hold, for ``document_projects.of``."""
    return Artifact(id=artifact.pk, file=artifact.file.name, source=artifact.source, document_type_id=type_name,
                    governing_prd=prd, projects=list(projects or ()))


def _title_on_main(record: Artifact) -> str:
    """The title of a specification as the library shows it, from its file
    on ``main``; its file name in words when the file cannot be read."""
    from library import features, gitrepo

    text = None
    parts = gitrepo.split_record_path(record.path)
    if parts is not None:
        try:
            repo = gitrepo.Repo(parts[0])
            relative = gitrepo.clean_relative_path(parts[1])
            out = repo.git('show', f'{gitrepo.MAIN_BRANCH}:{relative}', check=False).stdout
            text = out.decode('utf-8', 'replace') if out else None
        except gitrepo.BadPath:
            text = None
    return features._feature_name(text, record.path)


def _judge_projects(artifact: Artifact, *, new_type_name, new_prd, projects, specifications) -> dict:
    """The stored projects the call writes, by record, or a refusal in the
    order of the brief's table (Shared Library REQ-03, REQ-05).
    ``artifact`` still holds what it held; ``projects`` is the list the call
    names or ``UNSET``; ``specifications`` are the locked specifications of
    ``artifact``. The result maps each record whose stored list changes to
    its new list; ``artifact`` comes first."""
    from library import document_projects
    from workitems import registry

    writes: dict = {}
    stored = list(artifact.projects or ())
    will_be = _as_it_will_be(artifact, type_name=new_type_name, prd=new_prd, projects=stored)
    present = document_projects.of(will_be, prd=new_prd)

    named = projects is not UNSET
    if named:
        projects = list(projects)
        # 1. The present answer: nothing is written and nothing is refused.
        if tuple(projects) == present.names and not present.missing:
            projects = UNSET
    if new_type_name not in (PRD_TYPE, FEATURE_TYPE):
        # Another type loses its stored projects, with a history row.
        if projects is not UNSET:
            raise MetadataRefused(PROJECTS_ONLY_FOR_PRD_OR_FEATURE, code=ERROR_PROJECTS_NOT_ALLOWED)
        if stored:
            writes[artifact] = []
        return writes

    if projects is UNSET:
        if new_type_name == FEATURE_TYPE and present.choices and not named:
            # A specification that gets another PRD keeps its project when
            # the new PRD has it; otherwise the call names one (REQ-05). Its
            # project is the present answer: a stored value that a PRD of
            # one project left unread does not come back.
            before = document_projects.of(artifact).names
            if len(before) != 1 or before[0] not in present.choices:
                raise MetadataRefused(f'the projects of its {PRD_TYPE}: {", ".join(present.choices)}',
                                      code=ERROR_PROJECT_REQUIRED)
            if stored != list(before):
                writes[artifact] = list(before)
        return writes

    # 2. Only a PRD or a specification in a library repository.
    repo_name = document_projects._library_repository_of(artifact)
    if repo_name is None:
        raise MetadataRefused(PROJECTS_ONLY_FOR_PRD_OR_FEATURE, code=ERROR_PROJECTS_NOT_ALLOWED)
    # 3. A PRD belongs to at least one project.
    if new_type_name == PRD_TYPE and not projects:
        raise MetadataRefused(PRD_NEEDS_A_PROJECT, code=ERROR_PROJECT_REQUIRED)
    # 4. Each name is registered and connected to the repository.
    for name in projects:
        if not document_projects.is_connected(name, repo_name):
            raise MetadataRefused(name, code=ERROR_UNKNOWN_PROJECT)

    if new_type_name == FEATURE_TYPE:
        # 5. One project of a shared PRD; under a PRD of one project only
        # that project, which stores nothing and was taken by step 1.
        prd_names = present.choices or present.names
        if not present.choices or len(projects) != 1 or projects[0] not in present.choices:
            raise MetadataRefused(f'the projects of its {PRD_TYPE}: {", ".join(prd_names) or "none"}',
                                  code=ERROR_PROJECT_REQUIRED)
        if projects != stored:
            writes[artifact] = projects
        return writes

    # A PRD. 6. A project leaves while a specification on main belongs to
    # it. A former name that is not registered does not count when the new
    # list has one name.
    former = document_projects.of(artifact).names if artifact.document_type_id == PRD_TYPE else ()
    leaving = [name for name in former if name not in projects]
    if len(projects) == 1:
        leaving = [name for name in leaving if registry.get_project(name) is not None]
    for name in leaving:
        users = [spec for spec in specifications
                 if document_projects.of(spec, prd=artifact).names == (name,) and document_projects.on_main(spec)]
        if users:
            titles = ', '.join(sorted(_title_on_main(spec) for spec in users))
            raise MetadataRefused(f'the project {name} is in use by: {titles}', code=ERROR_PROJECT_IN_USE,
                                  http_status=409)
    if projects != stored:
        writes[artifact] = projects
    # A PRD becomes shared: each specification holds the former project,
    # also over an older stored value, so none is ever without one.
    if len(former) == 1 and len(projects) > 1:
        for spec in specifications:
            if list(spec.projects or ()) != [former[0]]:
                writes[spec] = [former[0]]
    return writes


def start_as_draft(artifact: Artifact, *, actor: str, changed_at=None) -> bool:
    """Documents by Status REQ-04: a record that Core has just created with a
    specification type and no status starts as Draft, with one history row
    whose previous value is empty and whose actor is who added the document.

    Call it in the creation's transaction, after ``Artifact.objects.create``
    and before the record's ``artifact.uploaded`` event: that event reads the
    whole record, so no second event is written. It is Core's own step and
    needs no right to set a status. Returns whether it set Draft."""
    doc_type = artifact.document_type
    if artifact.status or doc_type is None or not doc_type.is_specification:
        return False
    ArtifactStatusChange.objects.create(
        artifact=artifact, previous_status=None, new_status=STATUS_DRAFT, actor=actor,
        changed_at=changed_at or timezone.now(),
    )
    artifact.status = STATUS_DRAFT
    artifact.save(update_fields=['status'])
    return True


def apply_metadata(artifact_id, *, actor: str, caller: str = CALLER_PERSON, document_type=UNSET, status=UNSET,
                   supersedes=(), agent_id: str | None = None, task_id=None, basis=None,
                   governing_prd=UNSET, projects=UNSET, document_identifier=UNSET, target_version=UNSET) -> bool:
    """Core's metadata write — the one path that sets a document's type,
    status, supersession links, governing PRD, stored projects, Document ID
    and target version (REQ-04, REQ-05, REQ-08; Governing PRD Link REQ-05;
    Shared Library REQ-03; Facts about a Document REQ-02, REQ-05). A
    record's creation is the one other place that sets a type or a governing
    PRD. Both the
    authenticated HTTP call (``views.set_metadata``) and the admin's type
    choice go through it, and so does the library API's status set and Core's
    setting of In Progress at a person's start of a feature.

    ``caller`` is the class of who is calling (``CALLER_PERSON``,
    ``CALLER_AGENT`` or ``CALLER_CORE``), given by the call's own view and
    never read from ``actor``; a status outside the class's row is refused
    (Definition Work Tracking REQ-10). It defaults to a person only for the
    admin's retype (``artifacts/admin.py``), which sets no status and is a
    person's call; every route that sets a status passes it.

    ``document_type`` is a type name or ``None`` (remove the type);
    ``status`` is one of the six values; ``supersedes`` is artifact ids this
    artifact supersedes; ``governing_prd`` is the id of the PRD this
    specification belongs to; ``projects`` is a list of different project
    names; ``document_identifier`` and ``target_version`` are the two facts,
    a string or ``None``, an empty value clearing the fact. An argument left
    at ``UNSET`` is not touched. The
    whole call is one transaction: it either commits every change with its
    history and its announcement, or raises ``MetadataRefused`` and writes
    nothing.

    - A status off the ladder is refused ``status-not-on-ladder`` (400); one
      outside the caller's row ``status-not-settable-by-caller`` (403); one
      for a document whose resulting type is not a specification type, or an
      untyped one, ``no-statuses-for-type`` (400). Checked in that order.
    - Delivered (Definition Work Tracking REQ-17) is the one status whose
      acceptance reads the call's ``task_id`` and ``basis``: an agent (named
      by ``agent_id``, the credential's agent) must name a delivery-check
      task assigned to it, else 403 ``status-not-settable-by-caller``; after
      the type check, every artifact in the basis must have a linked work
      item and every one ``done``, else 409 ``delivered-condition-not-met``
      (``artifacts.delivered``). Both are read inside this transaction.
      ``CALLER_CORE`` skips both checks (Features View REQ-06): Core sets
      Delivered itself only through ``artifacts.delivered_fill``.
    - A retype to a type without a status, or removing the type, clears the
      status, with that change in the status history.
    - A retype from no type, or from a type without a status, to a
      specification type, with no status named, sets Draft (Documents by
      Status REQ-04), with that change in the status history.
    - The governing PRD follows ``check_governing_prd``: a retype into
      Feature Specification names one, a retype out of it clears it, a PRD
      that governs a specification keeps its type (409), and a specification
      whose link is empty can still be given a status. Every change is in the
      link's history.
    - The projects (Shared Library REQ-03, REQ-05) are judged only when the
      call names projects, or changes the type or the governing PRD; a
      call that changes neither, such as a status, is never refused for a
      missing project. ``_judge_projects`` holds the refusals in the
      brief's order: ``PROJECTS_NOT_ALLOWED``, ``PROJECT_REQUIRED``,
      ``UNKNOWN_PROJECT``, ``PROJECT_REQUIRED``, ``PROJECT_IN_USE`` (409).
      The present answer writes nothing. A name given twice is refused
      without a code. A PRD that goes from one project to several stores
      the former one on each of its specifications; a document that stops
      being a PRD or a specification loses its stored projects. Each
      changed record has a history row and its own event.
    - The Document ID and the target version (Facts about a Document
      REQ-02) are judged by ``clean_fact`` (400 ``DOCUMENT_ID_INVALID``,
      ``TARGET_VERSION_INVALID``). A Document ID another record holds is
      refused 409 ``DOCUMENT_ID_IN_USE``, naming that record, also when two
      calls pass the check together and the database refuses the second
      (``uq_artifact_document_identifier``). Each change has a row in the
      fact history and is named in ``changed`` (``documentIdentifier``,
      ``targetVersion``). A retype keeps both.
    - ``updated_at`` is never touched.

    Returns whether anything changed (an unchanged call announces nothing).
    """
    from . import delivered, events

    if caller not in SETTABLE_BY_CALLER:
        raise ValueError(f'unknown caller class {caller!r}')

    artifact_id = _uuid(artifact_id)
    if governing_prd is not UNSET and governing_prd is not None:
        governing_prd = _uuid(governing_prd)
    if projects is not UNSET:
        if isinstance(projects, str) or not all(isinstance(name, str) and name for name in projects):
            raise MetadataRefused('projects must be a list of project names')
        projects = list(projects)
        if len(set(projects)) != len(projects):
            raise MetadataRefused('the names of the projects must be different')
    facts = {}
    if document_identifier is not UNSET:
        facts[FACT_DOCUMENT_IDENTIFIER] = clean_fact(FACT_DOCUMENT_IDENTIFIER, document_identifier)
    if target_version is not UNSET:
        facts[FACT_TARGET_VERSION] = clean_fact(FACT_TARGET_VERSION, target_version)

    def with_specifications(record: Artifact) -> bool:
        # The specifications of a PRD are judged when its projects or its
        # type may change.
        return record.document_type_id == PRD_TYPE and (projects is not UNSET or document_type is not UNSET)

    with transaction.atomic():
        records = _lock_for_metadata(artifact_id, governing_prd, with_specifications=with_specifications)
        artifact = records.get(artifact_id)
        if artifact is None:
            raise MetadataRefused(f'no artifact {artifact_id}')
        specifications = [record for record in records.values() if record.governing_prd_id == artifact_id]
        changed: list[str] = []
        now = timezone.now()

        new_type = artifact.document_type
        if document_type is not UNSET:
            new_type = None
            if document_type is not None:
                new_type = DocumentType.objects.filter(pk=document_type).first()
                if new_type is None:
                    raise MetadataRefused(f'{document_type!r} is not a valid document type')
        new_type_name = new_type.pk if new_type else None
        had_status = artifact.document_type is not None and artifact.document_type.is_specification
        previous_prd = artifact.governing_prd
        new_prd = check_governing_prd(artifact, new_type_name, governing_prd, records)
        project_writes = {}
        if projects is not UNSET or new_type_name != artifact.document_type_id or new_prd != previous_prd:
            project_writes = _judge_projects(artifact, new_type_name=new_type_name, new_prd=new_prd,
                                             projects=projects, specifications=specifications)
        if new_type_name != artifact.document_type_id:
            artifact.document_type = new_type
            changed.append('type')

        has_status = artifact.document_type is not None and artifact.document_type.is_specification
        new_status = artifact.status
        if status is not UNSET:
            if status not in STATUS_VALUES:
                raise MetadataRefused(f'{status!r} is not a status on the ladder',
                                      code=ERROR_STATUS_NOT_ON_LADDER)
            if status not in SETTABLE_BY_CALLER[caller]:
                raise MetadataRefused(f'{status!r} is not a status a {caller} may set',
                                      code=ERROR_STATUS_NOT_SETTABLE_BY_CALLER, http_status=403)
            # Features View REQ-06: only Core's own caller skips the task
            # and the basis; an agent still needs both, and a person is not
            # in Delivered's row at all.
            if status == STATUS_DELIVERED and caller != CALLER_CORE:
                delivered.require_delivery_check_task(task_id, agent_id=agent_id)
            if not has_status:
                raise MetadataRefused(
                    'a status is held only on a document of a specification type '
                    f'(this document is {artifact.document_type_id or "untyped"})',
                    code=ERROR_NO_STATUSES_FOR_TYPE)
            if status == STATUS_DELIVERED and caller != CALLER_CORE:
                delivered.require_basis_done(basis)
            new_status = status
        elif not has_status:
            new_status = None
        elif not had_status:
            # Documents by Status REQ-04: a retype from no type, or from a
            # type without a status, to a specification type starts as
            # Draft. A retype between the two specification types keeps the
            # status, also an empty one.
            new_status = STATUS_DRAFT
        if new_status != artifact.status:
            ArtifactStatusChange.objects.create(
                artifact=artifact, previous_status=artifact.status, new_status=new_status, actor=actor,
                changed_at=now,
            )
            artifact.status = new_status
            changed.append('status')
        if new_prd != previous_prd:
            record_governing_prd(artifact, previous=previous_prd, new=new_prd, actor=actor, changed_at=now)
            artifact.governing_prd = new_prd
            changed.append('governingPrd')
        if artifact in project_writes:
            new_projects = project_writes.pop(artifact)
            record_projects(artifact, previous=artifact.projects, new=new_projects, actor=actor, changed_at=now)
            artifact.projects = new_projects
            changed.append('projects')
        # Facts about a Document REQ-02: the Document ID and the target version.
        new_identifier = facts.get(FACT_DOCUMENT_IDENTIFIER, artifact.document_identifier)
        if new_identifier != artifact.document_identifier:
            holder = document_id_holder(new_identifier, besides=artifact.pk)
            if holder is not None:
                raise _document_id_in_use(new_identifier, holder)
        for fact, column in ((FACT_DOCUMENT_IDENTIFIER, 'document_identifier'),
                             (FACT_TARGET_VERSION, 'target_version')):
            if fact in facts and facts[fact] != getattr(artifact, column):
                record_fact(artifact, fact=fact, previous=getattr(artifact, column), new=facts[fact], actor=actor,
                            changed_at=now)
                setattr(artifact, column, facts[fact])
                changed.append(fact)

        if changed:
            # Only the metadata columns: never ``updated_at``. Two calls can
            # pass the check of the Document ID together; the database
            # refuses the second, and the savepoint keeps that refusal ours.
            try:
                with transaction.atomic():
                    artifact.save(update_fields=['document_type', 'status', 'governing_prd', 'projects',
                                                 'document_identifier', 'target_version'])
            except IntegrityError as err:
                if not _violates_document_identifier(err):
                    raise
                raise _document_id_in_use(new_identifier, _holder_of(new_identifier, artifact.pk)) from err
        # Shared Library REQ-03: the specifications of a PRD that becomes
        # shared, each with its history row and its own event.
        for spec, new_projects in project_writes.items():
            record_projects(spec, previous=spec.projects, new=new_projects, actor=actor, changed_at=now)
            spec.projects = new_projects
            spec.save(update_fields=['projects'])
            events.record_metadata_change(spec, changed=['projects'], actor=actor, changed_at=now, added=[])

        added = []
        for target_id in supersedes:
            target = Artifact.objects.filter(pk=target_id).first()
            if target is None:
                raise MetadataRefused(f'no artifact {target_id} to supersede')
            if not ArtifactSupersession.objects.filter(superseding=artifact, superseded=target).exists():
                ArtifactSupersession.objects.create(superseding=artifact, superseded=target, actor=actor, added_at=now)
                added.append(str(target.pk))
        if added:
            changed.append('supersedes')

        if changed:
            events.record_metadata_change(artifact, changed=changed, actor=actor, changed_at=now, added=added)
        return bool(changed)
