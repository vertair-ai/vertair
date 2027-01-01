"""
Shared Library REQ-02: the one answer to which projects a document belongs
to.

``of`` decides by the table of REQ-02; the first row that applies decides:

- A document outside every library repository: none.
- A PRD with stored projects: the stored projects, in their order.
- A PRD without stored projects: the project the repository is named after.
- A specification without a PRD in the same library repository: the project
  the repository is named after.
- A specification whose PRD belongs to one project: that project.
- A specification of a shared PRD, with a stored project that the PRD has:
  its stored project.
- A specification of a shared PRD without a stored project that the PRD
  has: none, and its project is missing.
- Any other document: none.

It reads the record's path, type, stored projects and governing PRD, and it
opens no file. A caller that reads many records uses
``select_related('governing_prd')``, so that no document costs a query.

The repository of a project is REQ-01's, and only ``project_repository`` in
``prd_requests`` holds that rule. It is imported inside the functions that
need it, because ``prd_requests`` uses this module.
"""

from __future__ import annotations

from typing import NamedTuple

from artifacts.models import FEATURE_TYPE, PRD_TYPE, Artifact

from . import gitrepo


class DocumentProjects(NamedTuple):
    """The answer for one document. ``missing`` is true only for a
    specification of a shared PRD without a stored project that the PRD has.
    ``choices`` holds the projects of the PRD, in order, for every
    specification of a shared PRD, and is empty in every other case."""

    names: tuple[str, ...]
    missing: bool
    choices: tuple[str, ...]


NONE = DocumentProjects((), False, ())


def is_connected(project: str, repo_name: str) -> bool:
    """True when the project is registered and its repository (REQ-01) has
    this name."""
    from workitems import registry

    from .prd_requests import project_repository

    if registry.get_project(project) is None:
        return False
    repo = project_repository(project)
    return repo is not None and repo.name == repo_name


def connected_projects(repo_name: str) -> list[str]:
    """Every registered project connected to this repository, sorted by
    name."""
    from workitems import registry

    from .prd_requests import project_repository

    connected = []
    for project in registry.get_project_names():
        repo = project_repository(project)
        if repo is not None and repo.name == repo_name:
            connected.append(project)
    return sorted(connected)


def on_main(record: Artifact) -> bool:
    """True when the record's file is a file on ``main`` of its
    repository."""
    parts = gitrepo.split_record_path(record.path)
    if parts is None:
        return False
    name, relative = parts
    try:
        repo = gitrepo.Repo(name)
        relative = gitrepo.clean_relative_path(relative)
    except gitrepo.BadPath:
        return False
    if not repo.exists():
        return False
    entry = repo.git('ls-tree', '-z', gitrepo.MAIN_BRANCH, '--', relative, check=False).stdout or b''
    return entry.split(b'\t', 1)[0].split(b' ')[1:2] == [b'blob']


def of(record: Artifact, prd: Artifact | None = None) -> DocumentProjects:
    """The projects of ``record`` by REQ-02's table. ``prd`` is the record of
    its governing PRD when the caller has it; otherwise the record's own
    ``governing_prd`` is read."""
    repo_name = _library_repository_of(record)
    if repo_name is None:
        return NONE
    doc_type = record.document_type_id
    if doc_type == PRD_TYPE:
        return _of_prd(record, repo_name)
    if doc_type != FEATURE_TYPE:
        return NONE
    if prd is None and record.governing_prd_id is not None:
        prd = record.governing_prd
    if prd is None or prd.document_type_id != PRD_TYPE or _repository_name(prd) != repo_name:
        # A PRD in another repository than its specification counts as no PRD.
        return _named(repo_name)
    prd_names = _of_prd(prd, repo_name).names
    if len(prd_names) <= 1:
        # An older stored value under a PRD of one project is not read.
        return DocumentProjects(prd_names, False, ())
    stored = tuple(record.projects or ())
    if stored and stored[0] in prd_names:
        return DocumentProjects(stored[:1], False, prd_names)
    return DocumentProjects((), True, prd_names)


def _of_prd(record: Artifact, repo_name: str) -> DocumentProjects:
    stored = tuple(record.projects or ())
    if stored:
        return DocumentProjects(stored, False, ())
    return _named(repo_name)


def _named(repo_name: str) -> DocumentProjects:
    """The project that the repository is named after: the connected
    project that carries the repository's name, or none. This is the one
    place of REQ-02's rule where a repository's name names a project."""
    connected = connected_projects(repo_name)
    return DocumentProjects((repo_name,), False, ()) if repo_name in connected else NONE


def _repository_name(record: Artifact) -> str | None:
    parts = gitrepo.split_record_path(record.path)
    return None if parts is None else parts[0]


def _library_repository_of(record: Artifact) -> str | None:
    """The name of the library repository that holds the record, or None
    for a record outside every library repository."""
    name = _repository_name(record)
    if name is None or name not in gitrepo.list_repos():
        return None
    return name
