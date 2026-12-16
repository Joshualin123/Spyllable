from django.urls import path

from . import session_views

urlpatterns = [
    path("single/", session_views.create_single),
    path("single/<uuid:session_id>/", session_views.single_state),
    path("single/<uuid:session_id>/start/", session_views.start_single),
    path("single/<uuid:session_id>/answer/", session_views.answer_single),
    path("single/<uuid:session_id>/skip/", session_views.skip_single),
    path("single/<uuid:session_id>/arm/", session_views.arm_single),
    path("single/<uuid:session_id>/timeout/", session_views.timeout_single),
    path("multi/", session_views.create_multi),
    path("multi/join/", session_views.join_multi),
    path("multi/<str:code>/leave/", session_views.leave_multi),
    path("multi/<str:code>/", session_views.multi_state),
    path("multi/<str:code>/start/", session_views.start_multi),
]
