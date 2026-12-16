"""WebSocket consumer for live multiplayer rooms."""

from __future__ import annotations

import asyncio
import json
import logging
from urllib.parse import parse_qs

from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncWebsocketConsumer
from channels.layers import get_channel_layer

from . import game_logic
from .broadcast import room_group_name
from .models import Room, RoomPlayer


logger = logging.getLogger(__name__)

_tickers: dict[str, asyncio.Task] = {}
_tickers_lock = asyncio.Lock()
_connection_counts: dict[tuple[str, str], int] = {}

# The room is re-checked at most this often; the wait shortens to the current
# word's deadline so an expired word is noticed as soon as it expires.
WAITING_TICK_SECONDS = 1.0
ACTIVE_TICK_SECONDS = 0.25
MIN_TICK_SECONDS = 0.01


def _group_name(code: str) -> str:
    return room_group_name(code)


def _load_player(code: str, token: str):
    try:
        return RoomPlayer.objects.select_related("room").get(
            room__code=code, token=token
        )
    except RoomPlayer.DoesNotExist:
        return None


def _set_connected(player_id: int, connected: bool) -> None:
    RoomPlayer.objects.filter(pk=player_id).update(is_connected=connected)


def _refresh_and_serialize(code: str):
    room = Room.objects.filter(code=code).first()
    if room is None:
        return None

    before = (room.status, room.round)
    changed = game_logic.refresh_room(room)
    state = game_logic.serialize_room(room)
    return changed or before != (room.status, room.round), state


def _submit_answer(code: str, token: str, word: str, round_value, held=None):
    room = Room.objects.filter(code=code).first()
    player = RoomPlayer.objects.filter(room__code=code, token=token).first()
    if room is None or player is None:
        return {"error": "Room or player not found"}

    before_round = room.round
    game_logic.refresh_room(room)
    player = RoomPlayer.objects.get(pk=player.pk)
    message, points, changed, _resume = game_logic.submit_room_answer(
        room, player, word, round_value, held
    )
    return {
        "error": None,
        "message": message,
        "points": points,
        "accepted": message == "Valid",
        "changed": changed or room.round != before_round or room.status != "active",
        "state": game_logic.serialize_room(room, token),
    }


def _restart_room(code: str, token: str):
    room = Room.objects.filter(code=code).first()
    host = RoomPlayer.objects.filter(room__code=code, token=token, is_host=True).first()
    if room is None or host is None:
        return {"error": "Only the host can restart the room"}

    if not game_logic.restart_room(room):
        return {"error": "Only a finished room can be restarted"}

    return {"error": None, "state": game_logic.serialize_room(room, token)}


def _arm_timer(code: str, token: str, round_value):
    room = Room.objects.filter(code=code).first()
    player = RoomPlayer.objects.filter(room__code=code, token=token).first()
    if room is None or player is None:
        return None
    game_logic.arm_room_timer(room, player, round_value)
    room.refresh_from_db()
    return game_logic.serialize_room(room, token)


def _timeout_turn(code: str, token: str, round_value):
    room = Room.objects.filter(code=code).first()
    player = RoomPlayer.objects.filter(room__code=code, token=token).first()
    if room is None or player is None:
        return {"error": "Room or player not found", "state": None}
    applied = game_logic.timeout_room(room, player, round_value)
    room.refresh_from_db()
    return {
        "error": None if applied else "The word clock is still running",
        "state": game_logic.serialize_room(room, token),
        "changed": applied,
    }


def _tick_delay(state: dict) -> float:
    """How long to wait before checking the room again."""
    if state["status"] == "waiting":
        return WAITING_TICK_SECONDS

    # Wake when the word ends, so the next word (or turn) is broadcast right
    # away instead of at the following full tick.
    if state.get("word_ends_at"):
        remaining = state["word_remaining_seconds"] + 0.01
        return max(MIN_TICK_SECONDS, min(ACTIVE_TICK_SECONDS, remaining))

    return ACTIVE_TICK_SECONDS


async def _tick_room(code: str) -> None:
    """Apply room timers even when no one is typing, and broadcast changes."""

    logger.debug("Ticker started for %s", code)

    try:
        while True:
            outcome = await database_sync_to_async(_refresh_and_serialize)(code)
            if outcome is None:
                break

            changed, state = outcome
            if changed or state["status"] == "waiting":
                await get_channel_layer().group_send(
                    _group_name(code), {"type": "room.state", "state": state}
                )

            if state["status"] == "finished":
                break

            await asyncio.sleep(_tick_delay(state))
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.exception("Multiplayer room ticker failed for %s", code)
    finally:
        logger.debug("Ticker stopped for %s", code)
        _tickers.pop(code, None)


async def _ensure_ticker(code: str) -> None:
    async with _tickers_lock:
        task = _tickers.get(code)
        if task is None or task.done():
            _tickers[code] = asyncio.create_task(_tick_room(code))


async def stop_ticker(code: str) -> None:
    """Stop a room's timer task (used by tests and room cleanup)."""
    async with _tickers_lock:
        task = _tickers.pop(code, None)
    if task is not None and not task.done():
        task.cancel()


class MultiRoomConsumer(AsyncWebsocketConsumer):
    """One connection per player; room state is stored in the database."""

    async def connect(self) -> None:
        self.code = self.scope["url_route"]["kwargs"]["code"].upper()
        self.group_name = _group_name(self.code)

        query = parse_qs(self.scope.get("query_string", b"").decode("latin1"))
        self.token = (query.get("token") or [""])[0]

        player = await database_sync_to_async(_load_player)(self.code, self.token)
        if player is None:
            await self.close(code=4403)
            return

        self.player_id = player.pk
        self.player_name = player.name
        self.identity = (self.code, self.token)

        await self.channel_layer.group_add(self.group_name, self.channel_name)
        await self.accept()

        _connection_counts[self.identity] = _connection_counts.get(self.identity, 0) + 1
        await database_sync_to_async(_set_connected)(self.player_id, True)

        state = await database_sync_to_async(_refresh_and_serialize)(self.code)
        if state is not None:
            await self.channel_layer.group_send(
                self.group_name,
                {"type": "room.state", "state": state[1]},
            )
        await _ensure_ticker(self.code)

    async def disconnect(self, close_code) -> None:
        if not hasattr(self, "identity"):
            return

        await self.channel_layer.group_discard(self.group_name, self.channel_name)

        remaining = _connection_counts.get(self.identity, 1) - 1
        if remaining <= 0:
            _connection_counts.pop(self.identity, None)
            await database_sync_to_async(_set_connected)(self.player_id, False)
            state = await database_sync_to_async(_refresh_and_serialize)(self.code)
            if state is not None:
                await self.channel_layer.group_send(
                    self.group_name,
                    {"type": "room.state", "state": state[1]},
                )
        else:
            _connection_counts[self.identity] = remaining

    async def receive(self, text_data=None, bytes_data=None) -> None:
        if not text_data:
            return

        try:
            payload = json.loads(text_data)
        except json.JSONDecodeError:
            await self._send_error("Invalid message")
            return

        message_type = payload.get("type")
        if message_type == "ping":
            await self.send(json.dumps({"type": "pong"}))
            return

        if message_type == "restart":
            result = await database_sync_to_async(_restart_room)(self.code, self.token)
            if result.get("error"):
                await self._send_error(result["error"])
                return

            await self.channel_layer.group_send(
                self.group_name,
                {"type": "room.state", "state": result["state"]},
            )
            await _ensure_ticker(self.code)
            return

        if message_type == "arm":
            state = await database_sync_to_async(_arm_timer)(
                self.code, self.token, payload.get("round")
            )
            if state is not None:
                await self.channel_layer.group_send(
                    self.group_name, {"type": "room.state", "state": state}
                )
            return

        if message_type == "timeout":
            result = await database_sync_to_async(_timeout_turn)(
                self.code, self.token, payload.get("round")
            )
            if result.get("error") and not result.get("changed"):
                await self._send_error(result["error"])
                return
            if result.get("state") is not None:
                await self.channel_layer.group_send(
                    self.group_name, {"type": "room.state", "state": result["state"]}
                )
            return

        if message_type == "typing":
            text = str(payload.get("text") or "")[:100]
            await self.channel_layer.group_send(
                self.group_name,
                {
                    "type": "room.typing",
                    "name": self.player_name,
                    "text": text,
                    "round": payload.get("round"),
                },
            )
            return

        if message_type != "submit":
            await self._send_error("Unknown message type")
            return

        result = await database_sync_to_async(_submit_answer)(
            self.code,
            self.token,
            str(payload.get("word") or ""),
            payload.get("round"),
            payload.get("remaining_seconds"),
        )

        if result.get("error"):
            await self._send_error(result["error"])
            return

        await self.send(
            json.dumps(
                {
                    "type": "answer_result",
                    "message": result["message"],
                    "points": result["points"],
                    "accepted": result["accepted"],
                }
            )
        )

        if result["changed"]:
            await self.channel_layer.group_send(
                self.group_name,
                {"type": "room.state", "state": result["state"]},
            )

    async def room_state(self, event) -> None:
        await self._send_state(event["state"])

    async def room_typing(self, event) -> None:
        await self.send(
            json.dumps(
                {
                    "type": "typing",
                    "name": event["name"],
                    "text": event["text"],
                    "round": event["round"],
                }
            )
        )

    def _personalize(self, state: dict) -> dict:
        current_turn_id = state.get("current_turn_id")
        return {
            **state,
            "is_your_turn": current_turn_id == self.player_id,
            "players": [
                {
                    **player,
                    "is_you": player.get("id") == self.player_id,
                    "is_your_turn": player.get("id") == current_turn_id,
                }
                for player in state["players"]
            ],
        }

    async def _send_state(self, state: dict) -> None:
        await self.send(json.dumps({"type": "state", "state": self._personalize(state)}))

    async def _send_error(self, message: str) -> None:
        await self.send(json.dumps({"type": "error", "message": message}))
