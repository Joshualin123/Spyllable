"""REST endpoints for concurrent single-player sessions and multiplayer rooms."""

from __future__ import annotations

import json

from django.db import connection, transaction
from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_GET, require_POST

from . import game_logic
from .broadcast import broadcast_room_state
from .models import Room, RoomPlayer, SingleSession


@require_GET
def health(request):
    """Readiness probe: 200 when Django can reach the database, 503 otherwise."""
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
            cursor.fetchone()
    except Exception:
        return JsonResponse({"status": "unavailable"}, status=503)
    return JsonResponse({"status": "ok"})


def _json_body(request) -> dict | None:
    try:
        data = json.loads(request.body or b"{}")
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _get_single(session_id):
    try:
        return SingleSession.objects.get(pk=session_id)
    except (SingleSession.DoesNotExist, ValueError):
        return None


def _get_room(code: str):
    return Room.objects.filter(code=code.upper()).first()


# ---------------------------------------------------------------------------
# Single player
# ---------------------------------------------------------------------------


@csrf_exempt
@require_POST
def create_single(request):
    data = _json_body(request)
    if data is None:
        return JsonResponse({"error": "Invalid JSON body"}, status=400)

    settings = game_logic.read_settings(data, include_reset=True)
    word, syllables, queue = game_logic.opening_word()
    session = SingleSession.objects.create(
        settings=settings, word=word, syllables=syllables, word_queue=queue
    )
    return JsonResponse({"id": str(session.id)}, status=201)


@require_GET
def single_state(request, session_id):
    session = _get_single(session_id)
    if session is None:
        return JsonResponse({"error": "Session not found"}, status=404)

    game_logic.refresh_single(session)
    return JsonResponse(game_logic.serialize_single(session))


@csrf_exempt
@require_POST
def start_single(request, session_id):
    session = _get_single(session_id)
    if session is None:
        return JsonResponse({"error": "Session not found"}, status=404)

    game_logic.refresh_single(session)
    if not game_logic.start_single(session):
        return JsonResponse({"error": "Game already started"}, status=409)

    return JsonResponse(game_logic.serialize_single(session))


@csrf_exempt
@require_POST
def answer_single(request, session_id):
    session = _get_single(session_id)
    if session is None:
        return JsonResponse({"error": "Session not found"}, status=404)

    data = _json_body(request)
    if data is None:
        return JsonResponse({"message": "Invalid JSON body", "points": 0}, status=400)

    message, points, changed, resume = game_logic.answer_single(
        session,
        data.get("word", data.get("input_word", "")),
        data.get("remaining_seconds"),
    )
    # A correct answer and an already-expired word both move the game forward.
    status = 200 if points > 0 or changed else 400
    payload = {
        "message": message,
        "points": points,
        "state": game_logic.serialize_single(session),
    }
    if resume is not None:
        payload["resume_seconds"] = round(resume, 3)
    return JsonResponse(payload, status=status)


@csrf_exempt
@require_POST
def skip_single(request, session_id):
    session = _get_single(session_id)
    if session is None:
        return JsonResponse({"error": "Session not found"}, status=404)

    data = _json_body(request) or {}
    if session.status != "active":
        game_logic.refresh_single(session)
    if session.status != "active":
        return JsonResponse({"error": "Game is not active"}, status=409)

    game_logic.skip_single_word(session, data.get("round"))
    return JsonResponse(game_logic.serialize_single(session))


@csrf_exempt
@require_POST
def arm_single(request, session_id):
    session = _get_single(session_id)
    if session is None:
        return JsonResponse({"error": "Session not found"}, status=404)

    data = _json_body(request) or {}
    game_logic.arm_single(session, data.get("round"), data.get("seconds"))
    return JsonResponse(game_logic.serialize_single(session))


@csrf_exempt
@require_POST
def timeout_single(request, session_id):
    session = _get_single(session_id)
    if session is None:
        return JsonResponse({"error": "Session not found"}, status=404)

    data = _json_body(request) or {}
    game_logic.timeout_single(session, data.get("round"))
    return JsonResponse(game_logic.serialize_single(session))


# ---------------------------------------------------------------------------
# Multiplayer
# ---------------------------------------------------------------------------


@csrf_exempt
@require_POST
def create_multi(request):
    data = _json_body(request)
    if data is None:
        return JsonResponse({"error": "Invalid JSON body"}, status=400)

    name = str(data.get("name") or "").strip()
    if not name:
        return JsonResponse({"error": "A player name is required"}, status=400)

    settings = game_logic.read_multi_settings(data)
    word, syllables, queue = game_logic.opening_word()

    with transaction.atomic():
        code = game_logic.generate_room_code()
        room = Room.objects.create(
            code=code,
            settings=settings,
            word=word,
            syllables=syllables,
            word_queue=queue,
        )
        token = game_logic.generate_player_token()
        RoomPlayer.objects.create(
            room=room,
            token=token,
            name=name[:40],
            is_host=True,
            lives=settings["lives"],
        )

    return JsonResponse(
        {"code": code, "token": token, "state": game_logic.serialize_room(room, token)},
        status=201,
    )


@csrf_exempt
@require_POST
def join_multi(request):
    data = _json_body(request)
    if data is None:
        return JsonResponse({"error": "Invalid JSON body"}, status=400)

    code = str(data.get("code") or "").strip().upper()
    name = str(data.get("name") or "").strip()
    token = str(data.get("token") or "").strip()
    if not name:
        return JsonResponse({"error": "A player name is required"}, status=400)

    name = name[:40]
    with transaction.atomic():
        room = Room.objects.select_for_update().filter(code=code).first()
        if room is None:
            return JsonResponse({"error": "Room not found"}, status=404)
        if room.status != "waiting":
            return JsonResponse({"error": "This game has already started"}, status=409)

        existing = room.players.filter(token=token).first() if token else None
        if existing is not None:
            if (
                room.players.filter(name__iexact=name)
                .exclude(pk=existing.pk)
                .exists()
            ):
                return JsonResponse({"error": "That name is already taken"}, status=409)
            if existing.name != name:
                existing.name = name
                existing.save(update_fields=["name"])
            player = existing
            created = False
        else:
            if room.players.filter(name__iexact=name).exists():
                return JsonResponse({"error": "That name is already taken"}, status=409)
            if room.players.count() >= game_logic.MAX_PLAYERS_PER_ROOM:
                return JsonResponse({"error": "This room is full"}, status=409)
            token = game_logic.generate_player_token()
            player = RoomPlayer.objects.create(
                room=room,
                token=token,
                name=name,
                lives=game_logic.room_lives(room),
            )
            created = True

    broadcast_room_state(room.code)
    return JsonResponse(
        {
            "code": room.code,
            "token": player.token,
            "state": game_logic.serialize_room(room, player.token),
        },
        status=201 if created else 200,
    )


@csrf_exempt
@require_POST
def leave_multi(request, code):
    room = _get_room(code)
    if room is None:
        return JsonResponse({"error": "Room not found"}, status=404)

    data = _json_body(request) or {}
    token = str(data.get("token") or "").strip()
    if room.status != "waiting":
        return JsonResponse({"ok": True})

    room_code = None
    with transaction.atomic():
        room = Room.objects.select_for_update().filter(pk=room.pk).first()
        if room is None:
            return JsonResponse({"ok": True})
        player = room.players.filter(token=token).first()
        if player is None:
            return JsonResponse({"ok": True})
        was_host = player.is_host
        player.delete()
        remaining = list(room.players.order_by("joined_at", "id"))
        if not remaining:
            room.delete()
            return JsonResponse({"ok": True})
        if was_host:
            remaining[0].is_host = True
            remaining[0].save(update_fields=["is_host"])
        room_code = room.code

    if room_code:
        broadcast_room_state(room_code)
    return JsonResponse({"ok": True})


@require_GET
def multi_state(request, code):
    room = _get_room(code)
    if room is None:
        return JsonResponse({"error": "Room not found"}, status=404)

    game_logic.refresh_room(room)
    token = request.GET.get("token")
    return JsonResponse(game_logic.serialize_room(room, token))


@csrf_exempt
@require_POST
def start_multi(request, code):
    room = _get_room(code)
    if room is None:
        return JsonResponse({"error": "Room not found"}, status=404)

    data = _json_body(request)
    token = str((data or {}).get("token") or "")
    host = room.players.filter(token=token, is_host=True).first()
    if host is None:
        return JsonResponse({"error": "Only the host can start the game"}, status=403)

    game_logic.refresh_room(room)
    if not game_logic.start_room(room):
        return JsonResponse({"error": "Game already started"}, status=409)

    broadcast_room_state(room.code, token)
    return JsonResponse(game_logic.serialize_room(room, token))
