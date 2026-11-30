"""Shared game rules for single-player sessions and multiplayer rooms."""

from __future__ import annotations

import random
import secrets
import string
from datetime import timedelta

from django.db import transaction
from django.utils import timezone

from .dictionary import CHECK_DICT, START_DICT


START_WORDS = list(START_DICT.keys())
MAX_PLAYERS_PER_ROOM = 8
ROOM_CODE_LENGTH = 6


def random_word() -> tuple[str, list[str]]:
    word = random.choice(START_WORDS)
    return word, list(START_DICT[word])


def score_answer(syllables: list[str], submitted_word: str) -> tuple[str, int]:
    """Validate a word against the previous word's final syllable.

    Returns a message and the points earned (zero when the answer is invalid).
    """
    word = (submitted_word or "").strip().lower()

    if not word:
        return "Word cannot be empty", 0

    if word not in CHECK_DICT:
        return "Invalid Word", 0

    required_syllable = syllables[-1].lower()

    if not word.startswith(required_syllable):
        return "-".join(syllables), 0

    # A point per letter in the syllable reused, plus one per syllable answered.
    points = len(required_syllable) + len(CHECK_DICT[word])

    # If the required syllable is itself a word, answering is worth one point.
    if required_syllable in CHECK_DICT:
        points = 1

    return "Valid", points


def _clamped_int(value: object, default: int, low: int, high: int) -> int:
    try:
        result = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        result = default
    return max(low, min(high, result))


def _as_bool(value: object, default: bool) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on"}
    return bool(value)


def read_settings(data: dict, *, include_reset: bool) -> dict:
    settings = {
        "word_seconds": _clamped_int(data.get("word_seconds"), 5, 1, 10),
        "game_seconds": _clamped_int(data.get("game_seconds"), 60, 1, 180),
        "highlight_last": _as_bool(data.get("highlight_last"), False),
    }
    if include_reset:
        settings["show_reset"] = _as_bool(data.get("show_reset"), True)
    return settings


def _iso(value) -> str | None:
    if value is None:
        return None
    if timezone.is_naive(value):
        value = timezone.make_aware(value)
    return value.isoformat().replace("+00:00", "Z")


def _rate(points: int, elapsed_seconds: float) -> float:
    if points <= 0:
        return 0.0
    return round(points / (max(elapsed_seconds, 1.0) / 60.0), 2)


def _remaining(deadline, now) -> float:
    if deadline is None:
        return 0.0
    return round(max(0.0, (deadline - now).total_seconds()), 2)


def serialize_single(session, now=None) -> dict:
    now = now or timezone.now()
    settings = session.settings

    if session.status == "waiting" or session.started_at is None:
        elapsed = 0.0
        remaining = settings["game_seconds"]
        word_remaining = settings["word_seconds"]
    else:
        end = session.finished_at or now
        elapsed = max(0.0, (end - session.started_at).total_seconds())
        remaining = _remaining(session.ends_at, now)
        word_remaining = (
            _remaining(session.word_ends_at, now)
            if session.status == "active"
            else 0.0
        )

    final_rate = None
    if session.status == "finished":
        duration = (
            (session.finished_at or session.ends_at) - session.started_at
        ).total_seconds()
        final_rate = _rate(session.points, duration)

    return {
        "id": str(session.id),
        "mode": "single",
        "status": session.status,
        "settings": settings,
        "word": session.word,
        "syllables": session.syllables,
        "last_syllable": session.syllables[-1],
        "round": session.round,
        "points": session.points,
        "score_per_minute": _rate(session.points, elapsed),
        "final_score_per_minute": final_rate,
        "remaining_seconds": remaining,
        "word_remaining_seconds": word_remaining,
        "ends_at": _iso(session.ends_at),
        "word_ends_at": _iso(session.word_ends_at),
    }


def _advance_single_word(session, now) -> None:
    session.word, session.syllables = random_word()
    session.round += 1
    session.word_ends_at = now + timedelta(seconds=session.settings["word_seconds"])


def start_single(session):
    now = timezone.now()
    if session.status != "waiting":
        return False
    session.status = "active"
    session.started_at = now
    session.ends_at = now + timedelta(seconds=session.settings["game_seconds"])
    session.word_ends_at = now + timedelta(seconds=session.settings["word_seconds"])
    session.save(
        update_fields=["status", "started_at", "ends_at", "word_ends_at"]
    )
    return True


def refresh_single(session, now=None) -> bool:
    """Apply server-side timers to a session. Returns True when it changed."""
    if session.status != "active":
        return False

    now = now or timezone.now()

    if session.ends_at is not None and now >= session.ends_at:
        session.status = "finished"
        session.finished_at = session.ends_at
        session.save(update_fields=["status", "finished_at"])
        return True

    if session.word_ends_at is not None and now >= session.word_ends_at:
        _advance_single_word(session, now)
        session.save(update_fields=["word", "syllables", "round", "word_ends_at"])
        return True

    return False


def answer_single(session, submitted_word: str) -> tuple[str, int, bool]:
    """Return (message, points earned, state changed)."""
    if session.status != "active":
        return "Game is not active", 0, False

    message, points = score_answer(session.syllables, submitted_word)
    if points == 0:
        return message, 0, False

    session.points += points
    _advance_single_word(session, timezone.now())
    session.save(update_fields=["points", "word", "syllables", "round", "word_ends_at"])
    return message, points, True


def skip_single_word(session) -> None:
    _advance_single_word(session, timezone.now())
    session.save(update_fields=["word", "syllables", "round", "word_ends_at"])


def generate_room_code() -> str:
    alphabet = string.ascii_uppercase + string.digits
    from .models import Room

    while True:
        code = "".join(secrets.choice(alphabet) for _ in range(ROOM_CODE_LENGTH))
        if not Room.objects.filter(code=code).exists():
            return code


def generate_player_token() -> str:
    return secrets.token_urlsafe(24)


def _advance_room_word(room, now) -> None:
    room.word, room.syllables = random_word()
    room.round += 1
    room.word_ends_at = now + timedelta(seconds=room.settings["word_seconds"])


def serialize_room(room, token: str | None = None, now=None) -> dict:
    now = now or timezone.now()

    if room.status == "waiting" or room.started_at is None:
        elapsed = 0.0
        remaining = room.settings["game_seconds"]
        word_remaining = room.settings["word_seconds"]
    else:
        end = room.finished_at or now
        elapsed = max(0.0, (end - room.started_at).total_seconds())
        remaining = _remaining(room.ends_at, now)
        word_remaining = (
            _remaining(room.word_ends_at, now) if room.status == "active" else 0.0
        )

    players = []
    for player in room.players.all():
        final_rate = None
        if room.status == "finished":
            duration = (
                (room.finished_at or room.ends_at) - room.started_at
            ).total_seconds()
            final_rate = _rate(player.points, duration)

        players.append(
            {
                "name": player.name,
                "lives": player.lives,
                "points": player.points,
                "score_per_minute": _rate(player.points, elapsed),
                "final_score_per_minute": final_rate,
                "is_host": player.is_host,
                "is_you": token is not None and player.token == token,
                "connected": player.is_connected,
            }
        )

    return {
        "code": room.code,
        "status": room.status,
        "settings": room.settings,
        "word": room.word,
        "syllables": room.syllables,
        "last_syllable": room.syllables[-1],
        "round": room.round,
        "remaining_seconds": remaining,
        "word_remaining_seconds": word_remaining,
        "ends_at": _iso(room.ends_at),
        "word_ends_at": _iso(room.word_ends_at),
        "players": players,
        "winner": room.winner or None,
    }


def start_room(room) -> bool:
    if room.status != "waiting":
        return False

    now = timezone.now()
    room.status = "active"
    room.started_at = now
    room.ends_at = now + timedelta(seconds=room.settings["game_seconds"])
    room.word_ends_at = now + timedelta(seconds=room.settings["word_seconds"])
    room.save(update_fields=["status", "started_at", "ends_at", "word_ends_at"])
    return True


def _finish_room(room, now, winner: str = "") -> None:
    room.status = "finished"
    room.finished_at = now
    room.winner = winner
    room.save(update_fields=["status", "finished_at", "winner"])


def restart_room(room) -> bool:
    """Reset a finished room so everyone can play again in the same room."""
    word, syllables = random_word()
    with transaction.atomic():
        locked = type(room).objects.select_for_update().get(pk=room.pk)
        if locked.status != "finished":
            return False

        locked.status = "waiting"
        locked.word = word
        locked.syllables = syllables
        locked.round = 0
        locked.winner = ""
        locked.started_at = None
        locked.ends_at = None
        locked.word_ends_at = None
        locked.finished_at = None
        locked.save(
            update_fields=[
                "status",
                "word",
                "syllables",
                "round",
                "winner",
                "started_at",
                "ends_at",
                "word_ends_at",
                "finished_at",
            ]
        )
        locked.players.update(lives=3, points=0, last_answered_round=-1)

    room.refresh_from_db()
    return True


def refresh_room(room, now=None) -> bool:
    """Apply shared timers and lives; returns True when the room changed."""
    if room.status != "active":
        return False

    now = now or timezone.now()

    if room.ends_at is not None and now >= room.ends_at:
        leader = room.players.order_by("-points", "joined_at", "id").first()
        _finish_room(room, room.ends_at, leader.name if leader else "")
        return True

    if room.word_ends_at is None or now < room.word_ends_at:
        return False

    with transaction.atomic():
        locked = type(room).objects.select_for_update().get(pk=room.pk)
        if locked.status != "active" or now < locked.word_ends_at:
            return False

        players = list(locked.players.select_for_update())
        for player in players:
            if player.lives > 0 and player.last_answered_round != locked.round:
                player.lives -= 1
                player.save(update_fields=["lives"])

        alive = [player for player in players if player.lives > 0]

        # A solo room should keep going until its timer expires or the player
        # runs out of lives. With two or more players, one survivor wins.
        should_finish = not alive or (len(players) > 1 and len(alive) == 1)
        if should_finish:
            winner = alive[0].name if len(alive) == 1 else ""
            _finish_room(locked, now, winner)
        else:
            _advance_room_word(locked, now)
            locked.save(update_fields=["word", "syllables", "round", "word_ends_at"])

        # Keep the caller's instance in sync with the locked database values.
        room.status = locked.status
        room.finished_at = locked.finished_at
        room.winner = locked.winner
        room.word = locked.word
        room.syllables = locked.syllables
        room.round = locked.round
        room.word_ends_at = locked.word_ends_at

    return True


def submit_room_answer(
    room, player, submitted_word: str, expected_round: object = None
) -> tuple[str, int, bool]:
    """Score an answer and advance the shared word if everyone has answered."""
    with transaction.atomic():
        locked_room = type(room).objects.select_for_update().get(pk=room.pk)
        locked_player = type(player).objects.select_for_update().get(pk=player.pk)

        if locked_room.status != "active":
            return "Game is not active", 0, False

        if locked_player.lives <= 0:
            return "You are out of lives", 0, False

        if expected_round is not None:
            try:
                if int(expected_round) != locked_room.round:
                    return "The word changed, try again", 0, False
            except (TypeError, ValueError):
                return "Invalid word round", 0, False

        message, points = score_answer(locked_room.syllables, submitted_word)
        if points == 0:
            return message, 0, False

        locked_player.points += points
        locked_player.last_answered_round = locked_room.round
        locked_player.save(update_fields=["points", "last_answered_round"])

        changed = False
        alive = locked_room.players.filter(lives__gt=0)
        if all(other.last_answered_round == locked_room.round for other in alive):
            _advance_room_word(locked_room, timezone.now())
            locked_room.save(
                update_fields=["word", "syllables", "round", "word_ends_at"]
            )
            changed = True

        # Keep the caller's instances in sync with the locked database values.
        room.word = locked_room.word
        room.syllables = locked_room.syllables
        room.round = locked_room.round
        room.word_ends_at = locked_room.word_ends_at
        player.points = locked_player.points
        player.last_answered_round = locked_player.last_answered_round

        return message, points, changed
