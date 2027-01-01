"""URL routing for the library API (``library/views.py`` lists every route,
naming the modules that list the work-item, decision, PRD-request and chat routes
in detail).

The last route takes every other path under ``/api``, so a request there
with neither a session nor a token is answered 401, not 404 (REQ-11)."""

from django.urls import path, re_path

from . import (
    acceptance, activity, approvals, chat, decisions, dispatch_pause, documents_by_status, feature_requests,
    feature_start, features, moves, new_work_item, prd_requests, prd_reviews, prototypes, releases, search,
    semantics, statuses, views, work_item_changes, work_items,
)

urlpatterns = [
    path('api/me', views.me),
    path('api/documents', views.list_documents),
    path('api/documents/<uuid:artifact_id>/status', views.document_status),
    # Before the catch-all below, which would take "by-status" for a path.
    path('api/documents/by-status', documents_by_status.by_status),
    path('api/documents/<path:ref>', views.document),
    path('api/merge', views.merge),
    path('api/work-items', work_items.list_work_items),
    path('api/work-items/new', new_work_item.new_work_item),
    path('api/work-items/<uuid:work_item_id>', work_items.work_item),
    path('api/work-items/<str:work_item_id>/comments', work_items.comment_on_work_item),
    path('api/work-items/<str:work_item_id>/resume', work_items.resume_work_item),
    path('api/work-items/<str:work_item_id>/change', work_item_changes.change),
    path('api/work-items/<str:work_item_id>/links', work_item_changes.add_link),
    path('api/work-items/<str:work_item_id>/links/<str:link_id>', work_item_changes.remove_link),
    path('api/work-items/<str:work_item_id>/review', prd_reviews.review),
    path('api/work-items/<str:work_item_id>/acceptance', acceptance.acceptance),
    path('api/work-items/<str:work_item_id>/approval', approvals.answer),
    path('api/work-items/<str:work_item_id>/release', releases.read),
    path('api/work-items/<str:work_item_id>/release/request', releases.request_release),
    path('api/work-items/<str:work_item_id>/release/cancel', releases.cancel),
    path('api/work-items/<str:work_item_id>/release/approve', releases.approve),
    path('api/work-items/<str:work_item_id>/release/check', releases.check),
    path('api/releases', releases.create),
    path('api/approvals', approvals.approvals),
    path('api/decisions', decisions.decisions),
    path('api/decisions/<uuid:decision_id>', decisions.decision),
    path('api/decisions/<uuid:decision_id>/answer', decisions.answer),
    path('api/decisions/<uuid:decision_id>/done', decisions.done),
    path('api/prd-requests', prd_requests.prd_requests),
    path('api/prd-requests/projects', prd_requests.projects),
    path('api/chat/sessions', chat.sessions),
    path('api/chat/sessions/<uuid:session_id>', chat.session),
    path('api/chat/sessions/<uuid:session_id>/messages', chat.messages),
    path('api/chat/sessions/<uuid:session_id>/interrupt', chat.interrupt),
    path('api/chat/sessions/<uuid:session_id>/events', chat.events),
    path('api/semantics/query', semantics.query),
    path('api/semantics/profile', semantics.profile),
    path('api/semantics/assertions', semantics.assertions_about),
    path('api/semantics/assertions/<int:assertion_id>', semantics.assertion),
    path('api/semantics/assertion-calls', semantics.assertion_calls),
    path('api/semantics/lifecycle', semantics.lifecycle),
    path('api/work-item-moves', moves.work_item_moves),
    path('api/projects/<str:project>/activity', activity.read),
    path('api/projects/<str:project>/dispatch-pause', dispatch_pause.read),
    path('api/projects/<str:project>/statuses', statuses.read),
    path('api/projects/<str:project>/statuses/<str:status>', statuses.write),
    path('api/prototypes', prototypes.read),
    path('api/search', search.search),
    path('api/features', features.list_features),
    path('api/features/<str:key>', features.read_feature),
    path('api/feature-requests', feature_requests.feature_requests),
    path('api/build-briefs/<uuid:brief_id>/start', feature_start.start),
    re_path(r'^api(?:/.*)?$', views.unknown),
]
