"""
ASGI config for mysite project.

It exposes the ASGI callable as a module-level variable named ``application``.

For more information on this file, see
https://docs.djangoproject.com/en/6.1/howto/deployment/asgi/
"""

import os

from django.core.asgi import get_asgi_application

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')

# Initialise Django before importing anything that touches models.
django_asgi_app = get_asgi_application()

if os.environ.get("RENDER") or os.environ.get("RENDER_SERVICE_ID"):
    from django.core.management import call_command

    call_command("migrate", interactive=False, verbosity=0)

from channels.routing import ProtocolTypeRouter, URLRouter  # noqa: E402
from channels.security.websocket import OriginValidator  # noqa: E402
from django.conf import settings  # noqa: E402

from polls.routing import websocket_urlpatterns  # noqa: E402


application = ProtocolTypeRouter(
    {
        "http": django_asgi_app,
        "websocket": OriginValidator(
            URLRouter(websocket_urlpatterns),
            [settings.FRONTEND_ORIGIN, "http://localhost:3000", 'https://syllabl-alpha.vercel.app'],
        ),
    }
)
