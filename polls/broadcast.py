"""Helpers for pushing fresh room state to every connected player."""

from __future__ import annotations

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer

from . import game_logic
from .models import Room


def room_group_name(code: str) -> str:
    return f"multi_{code.upper()}"


def broadcast_room_state(code: str, token: str | None = None) -> dict | None:
    """Serialize the latest room state and send it to the room's WebSocket group."""
    room = Room.objects.filter(code=code.upper()).first()
    if room is None:
        return None

    state = game_logic.serialize_room(room, token)
    async_to_sync(get_channel_layer().group_send)(
        room_group_name(code),
        {"type": "room.state", "state": state},
    )
    return state
