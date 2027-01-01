"""
Who is calling the library API — Agent Document Access REQ-11, REQ-12.

- **A person** is Core's Django session: logged in, active, and holding
  ``artifacts.change_artifact`` (E-3). Their name is the session user's
  username and is read from nothing else: no body, query or header that
  names an actor is read.
- **An agent** is a live bearer token (``artifacts.credentials``); its actor
  is ``<agentId>:<sessionId>``, the session id being the caller's claim. An
  agent token is accepted only where a view names the scope it needs (the
  merge's ``merge``); everywhere else it is refused with 403.
- **A chat session's token** (class ``chat``, Chat Panel REQ-05) is an
  agent's token whose actor is ``library-chat:<sessionId>``, the session id
  taken from the chat session's record in Redis, never from the call.
- **A chat's read** (Chat on Every Page REQ-09): a chat's token may also
  read as the chat's person, but only a ``GET`` (not ``HEAD`` or
  ``OPTIONS``) to a view that names ``read_scope``, and only while the
  credential is of the class ``chat`` and carries that scope. The person is
  the account the chat's record names by ``userId``; on every such read
  Core loads it afresh and answers 403 when the record names none, or the
  account is gone, not active, or lacks ``PERSON_PERMISSION``. Nothing
  falls back to another user, and no result is kept. The caller's ``user``
  is then that person, whose eyes the answer has; its ``username`` stays
  empty and its ``actor()`` still names the chat. Every other call with a
  chat's token is an agent's, as above. A chat that has ended has no live
  credential, so its token gets 401 before any of this is looked at.

With neither, the answer is 401 and a pointer to Core's login page; a
session user without the permission gets 403.

**CSRF follows the authentication.** The views are ``csrf_exempt`` so that a
call with neither a session nor a token reaches the 401 here, and a call a
token authenticates, which carries no cookie, needs no CSRF token. A
state-changing call the session authenticates is checked by Django's
``CsrfViewMiddleware`` here, as the middleware would have, whatever other
header it carries.
"""

from __future__ import annotations

import re
import secrets
from dataclasses import dataclass

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.http import JsonResponse
from django.middleware.csrf import CsrfViewMiddleware
from django.urls import reverse
from django.utils import timezone

from artifacts import credentials
from artifacts.models import CREDENTIAL_CLASS_CHAT, LibraryCredential
from workitems.models import ProjectToken

PERSON_PERMISSION = 'artifacts.change_artifact'
SAFE_METHODS = ('GET', 'HEAD', 'OPTIONS')


@dataclass
class Caller:
    """Who is calling. ``username`` is a person's own session's, and empty
    for a credential. ``user`` is the Django user whose eyes the answer has:
    ``request.user`` for a person, the chat's person for a chat's read, and
    None for any other credential."""
    username: str | None = None
    credential: LibraryCredential | None = None
    user: object | None = None

    @property
    def reader_name(self) -> str | None:
        """The username of ``user``, or None when there is none."""
        return self.user.get_username() if self.user is not None else None

    @property
    def chat_session(self) -> dict | None:
        """The chat session's record, for a ``chat`` credential
        (``credentials.authenticate`` attaches it); None otherwise."""
        return getattr(self.credential, 'chat_session', None)

    def actor(self, session_id: str | None = None) -> str:
        if self.credential is not None:
            if self.chat_session is not None:
                session_id = self.chat_session['sessionId']
            return f'{self.credential.name}:{session_id}'
        return self.username


def login_url() -> str:
    return reverse('account_login')


def _chat_reader(credential: LibraryCredential) -> tuple[Caller | None, JsonResponse | None]:
    """A chat's read: the caller with the chat's person as its ``user``, or
    the 403. The account is loaded and checked on every call."""
    record = getattr(credential, 'chat_session', None) or {}
    user_id = record.get('userId')
    if not user_id:
        return None, JsonResponse({'error': 'this chat\'s record names no person'}, status=403)
    try:
        user = get_user_model().objects.filter(pk=user_id).first()
    except (ValueError, TypeError, ValidationError):
        user = None
    if user is None or not user.is_active:
        return None, JsonResponse({'error': 'this chat\'s person is gone or not active'}, status=403)
    if not user.has_perm(PERSON_PERMISSION):
        return None, JsonResponse({'error': f'this chat\'s person lacks the {PERSON_PERMISSION} permission'},
                                  status=403)
    return Caller(credential=credential, user=user), None


def authenticate(request, *, agent_scope: str | None = None,
                 read_scope: str | None = None) -> tuple[Caller | None, JsonResponse | None]:
    """The caller, or the refusal to answer with. ``read_scope`` admits a
    chat's ``GET`` as its person (see the head of this module); every other
    credential's call takes the ``agent_scope`` path."""
    credential = credentials.authenticate(request)
    if credential is not None:
        if (read_scope is not None and request.method == 'GET'
                and credential.credential_class == CREDENTIAL_CLASS_CHAT and read_scope in credential.scopes):
            return _chat_reader(credential)
        if agent_scope is None:
            return None, JsonResponse({'error': 'an agent token cannot call this; it needs a person\'s session'},
                                      status=403)
        if agent_scope not in credential.scopes:
            return None, JsonResponse({'error': f'this credential lacks the {agent_scope} scope'}, status=403)
        return Caller(credential=credential), None
    user = request.user
    if not user.is_authenticated:
        return None, JsonResponse({'error': 'log in to Core first', 'login': login_url()}, status=401)
    if not user.is_active or not user.has_perm(PERSON_PERMISSION):
        return None, JsonResponse({'error': f'this user lacks the {PERSON_PERMISSION} permission'}, status=403)
    if request.method not in SAFE_METHODS:
        refusal = CsrfViewMiddleware(lambda _request: None).process_view(request, None, (), {})
        if refusal is not None:
            return None, refusal
    return Caller(username=user.get_username(), user=user), None


# ---------------------------------------------------------------------------
# Agent Runtime REQ-03: the per-project token
# ---------------------------------------------------------------------------
#
# A project's runtime calls Core's thread routes with its project's token, a
# bearer token like an agent credential's, issued by
# ``python manage.py issue_project_token --project <name>``. Core derives the
# project from the token and never from the request; a thread of another
# project is refused with 403 (``workitems.views``). Only the token's SHA-256
# is kept (``ProjectToken``, ``ck_project_token_hash``).

PROJECT_NAME = re.compile(r'^[a-z0-9][a-z0-9._-]*$')


class ProjectTokenRefused(ValueError):
    """The project token could not be issued; nothing was written."""


def issue_project_token(project: str) -> tuple[ProjectToken, str]:
    """Create a project token and return it with its token, which is not
    kept; the caller shows it once. The name is checked for form only, since
    a project's token is issued before the project is registered
    (``scripts/init-project.sh`` writes its environment first)."""
    if not isinstance(project, str) or not PROJECT_NAME.match(project):
        raise ProjectTokenRefused(f'{project!r} is not a project name: lower-case letters, digits, '
                                  f'".", "_" and "-", starting with a letter or digit')
    token = secrets.token_urlsafe(credentials.TOKEN_BYTES)
    record = ProjectToken.objects.create(project=project, token_hash=credentials.hash_token(token),
                                         issued_at=timezone.now())
    return record, token


def authenticate_project(request) -> tuple[str | None, JsonResponse | None]:
    """The project a request's live project token names, or the refusal: 401
    when the request carries no bearer token or one that names no live
    project token."""
    token = credentials.bearer_token(request)
    if token is None:
        return None, JsonResponse({'error': 'a project token is required'}, status=401)
    record = ProjectToken.objects.filter(token_hash=credentials.hash_token(token), revoked_at__isnull=True).first()
    if record is None:
        return None, JsonResponse({'error': 'the bearer token is not a live project token'}, status=401)
    return record.project, None
