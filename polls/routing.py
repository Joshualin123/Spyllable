from django.urls import re_path

from . import consumers


websocket_urlpatterns = [
    re_path(
        r"^ws/multi/(?P<code>[A-Za-z0-9]{6,8})/$",
        consumers.MultiRoomConsumer.as_asgi(),
    ),
]
