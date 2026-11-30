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
        "highlight_last": _as_bool(data.get("highlight_last"), True),
    }
    if include_reset:
        settings["show_reset"] = _as_bool(data.get("show_reset"), True)
    return settings


def read_multi_settings(data: dict) -> dict:
    """Settings for a multiplayer room, including mode and VS lives."""
    settings = read_settings(data, include_reset=False)
    mode = str(data.get("mode") or "vs").strip().lower()
    settings["mode"] = "coop" if mode in {"coop", "cooperative", "co-operative"} else "vs"
    settings["lives"] = _clamped_int(data.get("lives"), 3, 1, 10)
    return settings


def _room_settings(room) -> dict:
    """Room settings with defaults for rooms created before modes existed."""
    settings = dict(room.settings or {})
    settings.setdefault("word_seconds", 5)
    settings.setdefault("game_seconds", 60)
    settings.setdefault("highlight_last", True)
    settings.setdefault("mode", "vs")
    settings.setdefault("lives", 3)
    settings["mode"] = "coop" if settings["mode"] == "coop" else "vs"
    settings["lives"] = _clamped_int(settings["lives"], 3, 1, 10)
    return settings


def _room_mode(room) -> str:
    return "coop" if _room_settings(room)["mode"] == "coop" else "vs"


def room_lives(room) -> int:
    return _clamped_int(_room_settings(room)["lives"], 3, 1, 10)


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


def _ordered_room_players(room):
    return list(room.players.all())


def _eligible_turn_indices(room, players) -> list[int]:
    """Indices of players allowed to take the next turn."""
    if _room_mode(room) == "coop":
        return list(range(len(players)))
    alive = [index for index, player in enumerate(players) if player.lives > 0]
    return alive or list(range(len(players)))


def _current_turn(room, players=None):
    """Return the player whose turn it is and that player's index."""
    if players is None:
        players = _ordered_room_players(room)
    if not players:
        return None, 0

    eligible = _eligible_turn_indices(room, players)
    eligible_set = set(eligible)
    start = room.turn_index % len(players)
    for offset in range(len(players)):
        index = (start + offset) % len(players)
        if index in eligible_set:
            return players[index], index
    return players[start], start


def _advance_turn_index(room, players, current_index: int) -> int:
    """Move the turn to the next player who is still allowed to play."""
    if not players:
        return 0
    eligible = _eligible_turn_indices(room, players)
    eligible_set = set(eligible)
    for offset in range(1, len(players) + 1):
        index = (current_index + offset) % len(players)
        if index in eligible_set:
            return index
    return current_index % len(players)


def _advance_room_word(room, now) -> None:
    room.word, room.syllables = random_word()
    room.round += 1
    room.word_ends_at = now + timedelta(seconds=_room_settings(room)["word_seconds"])


def serialize_room(room, token: str | None = None, now=None) -> dict:
    now = now or timezone.now()
    settings = _room_settings(room)
    mode = settings["mode"]

    if room.status == "waiting" or room.started_at is None:
        elapsed = 0.0
        remaining = float(settings["game_seconds"]) if mode == "coop" else 0.0
        word_remaining = float(settings["word_seconds"])
    else:
        end = room.finished_at or now
        elapsed = max(0.0, (end - room.started_at).total_seconds())
        remaining = _remaining(room.ends_at, now) if room.ends_at is not None else 0.0
        word_remaining = (
            _remaining(room.word_ends_at, now) if room.status == "active" else 0.0
        )

    all_players = _ordered_room_players(room)
    current_player, current_index = _current_turn(room, all_players)
    final_duration = None
    if room.status == "finished" and room.started_at is not None:
        final_duration = (
            (room.finished_at or room.ends_at or now) - room.started_at
        ).total_seconds()

    players = []
    for player in all_players:
        players.append(
            {
                "name": player.name,
                "lives": player.lives,
                "points": player.points,
                "score_per_minute": _rate(player.points, elapsed),
                "final_score_per_minute": (
                    _rate(player.points, final_duration)
                    if final_duration is not None
                    else None
                ),
                "is_host": player.is_host,
                "is_you": token is not None and player.token == token,
                "is_your_turn": current_player is not None and player.pk == current_player.pk,
                "connected": player.is_connected,
            }
        )

    team_points = sum(player.points for player in all_players)
    return {
        "code": room.code,
        "status": room.status,
        "mode": mode,
        "settings": settings,
        "word": room.word,
        "syllables": room.syllables,
        "last_syllable": room.syllables[-1],
        "round": room.round,
        "turn_index": current_index,
        "current_turn": current_player.name if current_player else None,
        "is_your_turn": (
            token is not None and current_player is not None and current_player.token == token
        ),
        "team_points": sum(player.points for player in all_players),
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
    settings = _room_settings(room)
    room.status = "active"
    room.started_at = now
    room.turn_index = 0
    room.ends_at = (
        now + timedelta(seconds=settings["game_seconds"])
        if settings["mode"] == "coop"
        else None
    )
    room.word_ends_at = now + timedelta(seconds=settings["word_seconds"])
    room.save(
        update_fields=[
            "status",
            "started_at",
            "turn_index",
            "ends_at",
            "word_ends_at",
        ]
    )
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
        locked.turn_index = 0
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
                "turn_index",
                "winner",
                "started_at",
                "ends_at",
                "word_ends_at",
                "finished_at",
            ]
        )
        locked.players.update(
            lives=room_lives(locked), points=0, last_answered_round=-1
        )

    room.refresh_from_db()
    return True


def refresh_room(room, now=None) -> bool:
    """Apply turn timers, lives and co-op game time; True when state changed."""
    if room.status != "active":
        return False

    now = now or timezone.now()
    mode = _room_mode(room)

    if mode == "coop" and room.ends_at is not None and now >= room.ends_at:
        _finish_room(room, room.ends_at, "Team")
        return True

    if room.word_ends_at is None or now < room.word_ends_at:
        return False

    with transaction.atomic():
        locked = type(room).objects.select_for_update().get(pk=room.pk)
        if locked.status != "active" or now < locked.word_ends_at:
            return False

        players = list(locked.players.select_for_update().order_by("joined_at", "id"))
        current_player, current_index = _current_turn(locked, players)

        if current_player is None:
            _finish_room(locked, now)
        elif mode == "coop":
            # Co-op has no lives. A missed word simply passes the same word on.
            locked.round += 1
            locked.turn_index = _advance_turn_index(locked, players, current_index)
            locked.word_ends_at = now + timedelta(
                seconds=_room_settings(locked)["word_seconds"]
            )
            locked.save(update_fields=["round", "turn_index", "word_ends_at"])
        else:
            # VS: only the player whose turn timed out loses a life. The same
            # word is passed to the next living player.
            current_player.lives = max(0, current_player.lives - 1)
            current_player.save(update_fields=["lives"])
            alive = [player for player in players if player.lives > 0]

            if not alive or (len(players) > 1 and len(alive) == 1):
                winner = alive[0].name if len(alive) == 1 else ""
                _finish_room(locked, now, winner)
            else:
                locked.round += 1
                locked.turn_index = _advance_turn_index(locked, players, current_index)
                locked.word_ends_at = now + timedelta(
                    seconds=_room_settings(locked)["word_seconds"]
                )
                locked.save(update_fields=["round", "turn_index", "word_ends_at"])

        # Keep the caller's instance in sync with the locked database values.
        room.status = locked.status
        room.finished_at = locked.finished_at
        room.winner = locked.winner
        room.word = locked.word
        room.syllables = locked.syllables
        room.round = locked.round
        room.turn_index = locked.turn_index
        room.word_ends_at = locked.word_ends_at

    return True


def submit_room_answer(
    room, player, submitted_word: str, expected_round: object = None
) -> tuple[str, int, bool]:
    """Score the current player's answer and pass the turn on."""
    with transaction.atomic():
        locked_room = type(room).objects.select_for_update().get(pk=room.pk)
        locked_player = type(player).objects.select_for_update().get(pk=player.pk)

        if locked_room.status != "active":
            return "Game is not active", 0, False

        if _room_mode(locked_room) == "vs" and locked_player.lives <= 0:
            return "You are out of lives", 0, False

        if expected_round is not None:
            try:
                if int(expected_round) != locked_room.round:
                    return "The word changed, try again", 0, False
            except (TypeError, ValueError):
                return "Invalid word round", 0, False

        players = list(
            locked_room.players.select_for_update().order_by("joined_at", "id")
        )
        current_player, current_index = _current_turn(locked_room, players)
        if current_player is None or current_player.pk != locked_player.pk:
            return (
                f"Wait for {current_player.name}'s turn" if current_player else "No turn available",
                0,
                False,
            )

        message, points = score_answer(locked_room.syllables, submitted_word)
        if points == 0:
            return message, 0, False

        locked_player.points += points
        locked_player.last_answered_round = locked_room.round
        locked_player.save(update_fields=["points", "last_answered_round"])

        _advance_room_word(locked_room, timezone.now())
        locked_room.turn_index = _advance_turn_index(
            locked_room, players, current_index
        )
        locked_room.save(
            update_fields=[
                "word",
                "syllables",
                "round",
                "turn_index",
                "word_ends_at",
            ]
        )

        # Keep the caller's instances in sync with the locked database values.
        room.word = locked_room.word
        room.syllables = locked_room.syllables
        room.round = locked_room.round
        room.turn_index = locked_room.turn_index
        room.word_ends_at = locked_room.word_ends_at
        player.points = locked_player.points
        player.last_answered_round = locked_player.last_answered_round

        return message, points, True
