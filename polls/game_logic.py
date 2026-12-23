"""Shared game rules for single-player sessions and multiplayer rooms."""

from __future__ import annotations

import secrets
import string
from datetime import timedelta

from django.db import transaction
from django.utils import timezone

from .database import draw_words, get_check_syllables

MAX_PLAYERS_PER_ROOM = 12
ROOM_CODE_LENGTH = 6
# Words kept ready so the next deal is a memory pop, not a database read.
WORD_BATCH = 12
QUEUE_REFILL_AT = 4
# A client clock starts when the word is shown, which is slightly before the
# server stamps the deadline. Timeouts within this window are still on time.
CLIENT_TIMER_SKEW_SECONDS = 2.5
# How long a dealt word may sit before its clock is armed.
ARM_GRACE_SECONDS = 3
# Loading a word is not play time, so the game clock gives that wait back.
MAX_GAME_PAUSE_SECONDS = 3.0
# Seconds between the host pressing start and the first word being playable.
ROOM_START_COUNTDOWN_SECONDS = 3
# A game that never repeats a word is harder, so every word pays a little more.
NO_REUSE_MULTIPLIER = 1.3
# Every 100 points restores one missing VS life. Extra points stay banked.
POINTS_PER_LIFE = 100


def _stored_queue(raw) -> list[list]:
    queue: list[list] = []
    if not isinstance(raw, list):
        return queue
    for item in raw:
        if (
            isinstance(item, (list, tuple))
            and len(item) == 2
            and isinstance(item[0], str)
            and isinstance(item[1], list)
            and item[1]
        ):
            queue.append([item[0], list(item[1])])
    return queue


def take_next_word(queue) -> tuple[str, list[str], list]:
    """Pop the next preloaded word, refilling the batch when it runs low."""
    pending = _stored_queue(queue)
    if not pending:
        pending = [[word, syllables] for word, syllables in draw_words(WORD_BATCH)]
    word, syllables = pending.pop(0)
    if len(pending) < QUEUE_REFILL_AT:
        pending.extend(
            [[drawn, parts] for drawn, parts in draw_words(WORD_BATCH)]
        )
    return word, list(syllables), pending


def opening_word() -> tuple[str, list[str], list]:
    """The first word of a game, plus the batch that follows it."""
    return take_next_word([])


def submitted_words(raw) -> list[str]:
    """The answers already accepted in this game, in submission order."""
    if not isinstance(raw, list):
        return []
    return [word for word in raw if isinstance(word, str) and word]


def _reuse_allowed(settings) -> bool:
    """Answers may repeat unless the game was created with no-reuse on."""
    return _as_bool(settings.get("reuse_words"), True)


def _already_submitted(used_words, word: str) -> bool:
    """True when this answer was already accepted earlier in the game."""
    submitted = (word or "").strip().lower()
    if not submitted:
        return False
    return submitted in {played.lower() for played in submitted_words(used_words)}


def _remember_word(used_words, word: str) -> list[str]:
    return [*submitted_words(used_words), (word or "").strip()]


def _award(points: int, settings) -> int:
    """Apply the no-reuse score boost to an already validated word."""
    if points <= 0 or _reuse_allowed(settings):
        return points
    return int(points * NO_REUSE_MULTIPLIER + 0.5)


def _pause_seconds(dealt_at, now) -> float:
    """How long the game clock should give back for waiting on a word."""
    if dealt_at is None:
        return 0.0
    waited = (now - dealt_at).total_seconds()
    return max(0.0, min(MAX_GAME_PAUSE_SECONDS, waited))


def _reconcile_remaining(server_remaining: float, held, cap: float) -> float:
    """Keep the countdown the player still had, ignoring time spent waiting."""
    cap = float(cap)
    server_remaining = max(0.0, min(cap, float(server_remaining)))
    if held is None or held == "":
        return server_remaining
    try:
        client_remaining = float(held)
    except (TypeError, ValueError):
        return server_remaining
    client_remaining = max(0.0, min(cap, client_remaining))
    # A client may only give back time it could actually have had, plus a
    # little slack for the request that was already in flight.
    if client_remaining <= server_remaining + CLIENT_TIMER_SKEW_SECONDS:
        return client_remaining
    return server_remaining

def score_answer(syllables: list[str], submitted_word: str) -> tuple[str, int]:
    """Validate a word against the previous word's final syllable."""

    word = (submitted_word or "").strip().lower()

    if not word:
        return "Word cannot be empty", 0

    required_syllable = syllables[-1].lower()

    if word == required_syllable:
        return "Valid", 0

    word_syllables = get_check_syllables(word)

    if word_syllables is None:
        return "Invalid Word", 0

    if not word.startswith(required_syllable):
        return "-".join(syllables), 0

    return "Valid", len(word) - len(required_syllable)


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
        "reuse_words": _as_bool(data.get("reuse_words"), True),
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
    settings.setdefault("reuse_words", True)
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
        if session.status != "active":
            word_remaining = 0.0
        elif session.word_ends_at is None:
            # The clock has not started. Show the full allowance, not zero.
            word_remaining = float(settings["word_seconds"])
        else:
            word_remaining = _remaining(session.word_ends_at, now)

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
        "used_words": submitted_words(session.used_words),
        "points": session.points,
        "score_per_minute": _rate(session.points, elapsed),
        "final_score_per_minute": final_rate,
        "remaining_seconds": remaining,
        "word_remaining_seconds": word_remaining,
        "word_timer_running": session.status == "active" and session.word_ends_at is not None,
        "ends_at": _iso(session.ends_at),
        "word_ends_at": _iso(session.word_ends_at),
        "server_now": _iso(now),
    }


def _advance_single_word(session, now) -> None:
    """Deal the next preloaded word and leave its clock stopped."""
    word, syllables, queue = take_next_word(session.word_queue)
    session.word = word
    session.syllables = syllables
    session.word_queue = queue
    session.round += 1
    session.word_dealt_at = now
    session.word_ends_at = None


def _single_word_fields() -> list[str]:
    return [
        "word",
        "syllables",
        "word_queue",
        "round",
        "used_words",
        "word_dealt_at",
        "word_ends_at",
    ]


def _single_word_expired(session, now) -> bool:
    """True when the armed clock is up, or the client never armed it."""
    if session.word_ends_at is not None:
        return now >= session.word_ends_at
    if session.word_dealt_at is None:
        return False
    limit = float(session.settings["word_seconds"]) + ARM_GRACE_SECONDS
    return (now - session.word_dealt_at).total_seconds() >= limit


def start_single(session):
    now = timezone.now()
    if session.status != "waiting":
        return False
    session.status = "active"
    session.started_at = now
    session.ends_at = now + timedelta(seconds=session.settings["game_seconds"])
    # The word is already chosen. Its clock starts when the client shows it.
    session.word_dealt_at = now
    session.word_ends_at = None
    session.save(
        update_fields=["status", "started_at", "ends_at", "word_dealt_at", "word_ends_at"]
    )
    return True


def refresh_single(session, now=None) -> bool:
    """Apply server-side timers to a session. Returns True when it changed."""
    if session.status != "active":
        return False

    now = now or timezone.now()
    game_over = session.ends_at is not None and now >= session.ends_at
    word_over = _single_word_expired(session, now)
    if not game_over and not word_over:
        return False

    with transaction.atomic():
        locked = type(session).objects.select_for_update().get(pk=session.pk)
        if locked.status != "active":
            session.refresh_from_db()
            return False

        now = timezone.now()
        if locked.ends_at is not None and now >= locked.ends_at:
            locked.status = "finished"
            locked.finished_at = locked.ends_at
            locked.save(update_fields=["status", "finished_at"])
            session.refresh_from_db()
            return True

        if _single_word_expired(locked, now):
            _advance_single_word(locked, now)
            locked.save(update_fields=_single_word_fields())
            session.refresh_from_db()
            return True

    return False


def arm_single(session, expected_round, seconds=None) -> bool:
    """Start (or resume) the word clock now that the word is on screen."""
    with transaction.atomic():
        locked = type(session).objects.select_for_update().get(pk=session.pk)
        if locked.status != "active":
            session.refresh_from_db()
            return False
        try:
            if int(expected_round) != locked.round:
                session.refresh_from_db()
                return False
        except (TypeError, ValueError):
            return False

        # A fresh word is armed once. Resuming after a rejected answer passes
        # the time the player still had.
        if locked.word_ends_at is not None and seconds is None:
            session.refresh_from_db()
            return True

        duration = float(locked.settings["word_seconds"])
        if seconds is not None:
            duration = _reconcile_remaining(duration, seconds, duration)
            if duration <= 0:
                duration = 0.05
        now = timezone.now()
        locked.word_ends_at = now + timedelta(seconds=duration)
        fields = ["word_ends_at"]
        if seconds is None and locked.ends_at is not None:
            # The word clock only starts once the word is on screen, so the
            # game clock should not lose the time spent getting there.
            paused = _pause_seconds(locked.word_dealt_at, now)
            if paused > 0:
                locked.ends_at = locked.ends_at + timedelta(seconds=paused)
                fields.append("ends_at")
        locked.save(update_fields=fields)

    session.refresh_from_db()
    return True


def answer_single(session, submitted_word: str, held_remaining=None) -> tuple[str, int, bool, float | None]:
    """Return (message, points earned, state changed, seconds to resume)."""
    with transaction.atomic():
        locked = type(session).objects.select_for_update().get(pk=session.pk)
        now = timezone.now()
        if locked.status != "active":
            session.refresh_from_db()
            return "Game is not active", 0, False, None

        if locked.ends_at is not None and now >= locked.ends_at:
            locked.status = "finished"
            locked.finished_at = locked.ends_at
            locked.save(update_fields=["status", "finished_at"])
            session.refresh_from_db()
            return "Game is not active", 0, False, None

        if _single_word_expired(locked, now):
            _advance_single_word(locked, now)
            locked.save(update_fields=_single_word_fields())
            session.refresh_from_db()
            return "Time's up", 0, True, None

        cap = float(locked.settings["word_seconds"])
        if locked.word_ends_at is None:
            server_remaining = cap
        else:
            server_remaining = max(0.0, (locked.word_ends_at - now).total_seconds())

        message, points = score_answer(locked.syllables, submitted_word)
        if message != "Valid":
            resume = _reconcile_remaining(server_remaining, held_remaining, cap)
            # Put back the time the player still had. The request itself
            # must not shorten the next attempt at this same word.
            locked.word_ends_at = timezone.now() + timedelta(seconds=resume)
            locked.save(update_fields=["word_ends_at"])
            session.refresh_from_db()
            return message, 0, False, resume

        no_reuse = not _reuse_allowed(locked.settings)
        if no_reuse and _already_submitted(locked.used_words, submitted_word):
            # A repeat is not a valid answer here, but it is not a mistake in
            # reading the syllable either, so the word and its clock stay put.
            resume = _reconcile_remaining(server_remaining, held_remaining, cap)
            locked.word_ends_at = timezone.now() + timedelta(seconds=resume)
            locked.save(update_fields=["word_ends_at"])
            session.refresh_from_db()
            return "Already used that word", 0, False, resume

        if no_reuse:
            # Only no-reuse games keep the list; it is what rejects a repeat.
            locked.used_words = _remember_word(locked.used_words, submitted_word)
        awarded = _award(points, locked.settings)
        locked.points += awarded
        _advance_single_word(locked, timezone.now())
        locked.save(update_fields=["points", *_single_word_fields()])
        session.refresh_from_db()
        return message, awarded, True, None


def timeout_single(session, expected_round) -> bool:
    """Advance because the player's own word clock reached zero."""
    with transaction.atomic():
        locked = type(session).objects.select_for_update().get(pk=session.pk)
        now = timezone.now()
        if locked.status != "active":
            session.refresh_from_db()
            return False

        if locked.ends_at is not None and now >= locked.ends_at:
            locked.status = "finished"
            locked.finished_at = locked.ends_at
            locked.save(update_fields=["status", "finished_at"])
            session.refresh_from_db()
            return True

        try:
            if int(expected_round) != locked.round:
                session.refresh_from_db()
                return False
        except (TypeError, ValueError):
            session.refresh_from_db()
            return False

        if locked.word_ends_at is not None:
            remaining = (locked.word_ends_at - now).total_seconds()
            if remaining > CLIENT_TIMER_SKEW_SECONDS:
                session.refresh_from_db()
                return False

        _advance_single_word(locked, now)
        locked.save(update_fields=_single_word_fields())

    session.refresh_from_db()
    return True


def skip_single_word(session, expected_round=None) -> bool:
    """Deal another word immediately. The new word's clock stays stopped."""
    with transaction.atomic():
        locked = type(session).objects.select_for_update().get(pk=session.pk)
        now = timezone.now()
        if locked.status != "active":
            session.refresh_from_db()
            return False

        if locked.ends_at is not None and now >= locked.ends_at:
            locked.status = "finished"
            locked.finished_at = locked.ends_at
            locked.save(update_fields=["status", "finished_at"])
            session.refresh_from_db()
            return False

        if expected_round is not None:
            try:
                if int(expected_round) != locked.round:
                    session.refresh_from_db()
                    return False
            except (TypeError, ValueError):
                session.refresh_from_db()
                return False

        _advance_single_word(locked, now)
        locked.save(update_fields=_single_word_fields())

    session.refresh_from_db()
    return True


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
    """Deal the next preloaded word and leave its clock stopped."""
    word, syllables, queue = take_next_word(room.word_queue)
    room.word = word
    room.syllables = syllables
    room.word_queue = queue
    room.round += 1
    room.word_dealt_at = now
    room.word_ends_at = None
    room.failed_players = []


def _mark_word_failed(room, players, player) -> bool:
    """Record a failed word for this player; True when everyone failed it."""
    failed = [token for token in (room.failed_players or []) if isinstance(token, str)]
    if player.token not in failed:
        failed.append(player.token)
    room.failed_players = failed
    return bool(players) and all(fellow.token in failed for fellow in players)


def _room_word_expired(room, now) -> bool:
    """True when the shared word clock is up, or nobody armed it in time."""
    if room.word_ends_at is not None:
        return now >= room.word_ends_at
    if room.status != "active" or room.word_dealt_at is None:
        return False
    limit = float(_room_settings(room)["word_seconds"]) + ARM_GRACE_SECONDS
    return (now - room.word_dealt_at).total_seconds() >= limit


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
        if room.status != "active":
            word_remaining = 0.0
        elif room.word_ends_at is None:
            word_remaining = float(settings["word_seconds"])
        else:
            word_remaining = _remaining(room.word_ends_at, now)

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
                "id": player.pk,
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
        "started_at": _iso(room.started_at),
        "settings": settings,
        "word": room.word,
        "syllables": room.syllables,
        "last_syllable": room.syllables[-1],
        "round": room.round,
        "used_words": submitted_words(room.used_words),
        "turn_index": current_index,
        "current_turn": current_player.name if current_player else None,
        "current_turn_id": current_player.pk if current_player else None,
        "is_your_turn": (
            token is not None and current_player is not None and current_player.token == token
        ),
        "team_points": sum(player.points for player in all_players),
        "remaining_seconds": remaining,
        "word_remaining_seconds": word_remaining,
        "word_timer_running": room.status == "active" and room.word_ends_at is not None,
        "ends_at": _iso(room.ends_at),
        "word_ends_at": _iso(room.word_ends_at),
        "server_now": _iso(now),
        "players": players,
        "winner": room.winner or None,
    }


def start_room(room) -> bool:
    if room.status != "waiting":
        return False

    now = timezone.now()
    settings = _room_settings(room)
    starts_at = now + timedelta(seconds=ROOM_START_COUNTDOWN_SECONDS)
    room.status = "active"
    room.started_at = starts_at
    room.turn_index = 0
    room.ends_at = (
        starts_at + timedelta(seconds=settings["game_seconds"])
        if settings["mode"] == "coop"
        else None
    )
    # The opening word is already chosen. Its clock starts when the
    # current player confirms it is on screen after the countdown.
    room.word_dealt_at = starts_at
    room.word_ends_at = None
    room.failed_players = []
    room.save(
        update_fields=[
            "status",
            "started_at",
            "turn_index",
            "ends_at",
            "word_dealt_at",
            "word_ends_at",
            "failed_players",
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
    word, syllables, queue = opening_word()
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
        locked.word_dealt_at = None
        locked.word_ends_at = None
        locked.word_queue = queue
        locked.used_words = []
        locked.failed_players = []
        locked.finished_at = None
        locked.save(
            update_fields=[
                "status",
                "word",
                "syllables",
                "word_queue",
                "round",
                "turn_index",
                "winner",
                "started_at",
                "ends_at",
                "used_words",
                "failed_players",
                "word_dealt_at",
                "word_ends_at",
                "finished_at",
            ]
        )
        locked.players.update(
            lives=room_lives(locked),
            points=0,
            lives_restored=0,
            last_answered_round=-1,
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

    if not _room_word_expired(room, now):
        return False

    with transaction.atomic():
        locked = type(room).objects.select_for_update().get(pk=room.pk)
        now = timezone.now()
        if locked.status != "active" or not _room_word_expired(locked, now):
            return False

        players = list(locked.players.select_for_update().order_by("joined_at", "id"))
        current_player, current_index = _current_turn(locked, players)

        if current_player is None:
            _finish_room(locked, now)
        elif mode == "coop":
            # Co-op has no lives. A missed word passes on, unless everyone missed it.
            failed_all = _mark_word_failed(locked, players, current_player)
            locked.turn_index = _advance_turn_index(locked, players, current_index)
            if failed_all:
                _advance_room_word(locked, now)
            else:
                locked.round += 1
                locked.word_dealt_at = now
                locked.word_ends_at = None
            locked.save(
                update_fields=[
                    "round",
                    "turn_index",
                    "word",
                    "syllables",
                    "word_queue",
                    "failed_players",
                    "word_dealt_at",
                    "word_ends_at",
                ]
            )
        else:
            # VS: only the player whose turn timed out loses a life. The word
            # passes on until every player failed it once, then it is reset.
            current_player.lives = max(0, current_player.lives - 1)
            _restore_lives_from_points(current_player, room_lives(locked))
            current_player.save(update_fields=["lives", "lives_restored"])
            failed_all = _mark_word_failed(locked, players, current_player)
            alive = [player for player in players if player.lives > 0]

            if not alive or (len(players) > 1 and len(alive) == 1):
                winner = alive[0].name if len(alive) == 1 else ""
                _finish_room(locked, now, winner)
            else:
                locked.turn_index = _advance_turn_index(locked, players, current_index)
                if failed_all:
                    _advance_room_word(locked, now)
                else:
                    locked.round += 1
                    locked.word_dealt_at = now
                    locked.word_ends_at = None
                locked.save(
                    update_fields=[
                        "round",
                        "turn_index",
                        "word",
                        "syllables",
                        "word_queue",
                        "failed_players",
                        "word_dealt_at",
                        "word_ends_at",
                    ]
                )

        # Keep the caller's instance in sync with the locked database values.
        room.status = locked.status
        room.finished_at = locked.finished_at
        room.winner = locked.winner
        room.word = locked.word
        room.syllables = locked.syllables
        room.word_queue = locked.word_queue
        room.failed_players = locked.failed_players
        room.round = locked.round
        room.turn_index = locked.turn_index
        room.word_dealt_at = locked.word_dealt_at
        room.word_ends_at = locked.word_ends_at

    return True


def _restore_lives_from_points(player, max_lives: int) -> None:
    """Use 100-point milestones to refill missing lives. Extra points stay banked."""
    earned = player.points // POINTS_PER_LIFE
    available = earned - player.lives_restored
    missing = max(0, max_lives - player.lives)
    restored = min(available, missing)
    if restored > 0:
        player.lives += restored
        player.lives_restored += restored


def _sync_room_turn(room, locked_room, player, locked_player) -> None:
    room.word = locked_room.word
    room.syllables = locked_room.syllables
    room.word_queue = locked_room.word_queue
    room.used_words = locked_room.used_words
    room.failed_players = locked_room.failed_players
    room.round = locked_room.round
    room.turn_index = locked_room.turn_index
    room.word_dealt_at = locked_room.word_dealt_at
    room.word_ends_at = locked_room.word_ends_at
    room.status = locked_room.status
    room.finished_at = locked_room.finished_at
    room.winner = locked_room.winner
    player.points = locked_player.points
    player.lives = locked_player.lives
    player.lives_restored = locked_player.lives_restored
    player.last_answered_round = locked_player.last_answered_round


def submit_room_answer(
    room, player, submitted_word: str, expected_round: object = None, held_remaining=None
) -> tuple[str, int, bool, float | None]:
    """Score the current player's answer and pass the turn on.

    The fourth value is the word time to put back when the answer is rejected.
    """
    with transaction.atomic():
        locked_room = type(room).objects.select_for_update().get(pk=room.pk)
        locked_player = type(player).objects.select_for_update().get(pk=player.pk)
        now = timezone.now()

        if locked_room.status != "active":
            return "Game is not active", 0, False, None

        if _room_mode(locked_room) == "coop" and locked_room.ends_at is not None and now >= locked_room.ends_at:
            _finish_room(locked_room, locked_room.ends_at, "Team")
            _sync_room_turn(room, locked_room, player, locked_player)
            return "Game is not active", 0, True, None

        if _room_mode(locked_room) == "vs" and locked_player.lives <= 0:
            return "You are out of lives", 0, False, None

        if _room_word_expired(locked_room, now):
            return "Time's up", 0, False, None

        if expected_round is not None:
            try:
                if int(expected_round) != locked_room.round:
                    return "The word changed, try again", 0, False, None
            except (TypeError, ValueError):
                return "Invalid word round", 0, False, None

        players = list(
            locked_room.players.select_for_update().order_by("joined_at", "id")
        )
        current_player, current_index = _current_turn(locked_room, players)
        if current_player is None or current_player.pk != locked_player.pk:
            return (
                f"Wait for {current_player.name}'s turn" if current_player else "No turn available",
                0,
                False,
                None,
            )

        cap = float(_room_settings(locked_room)["word_seconds"])
        timer_running = locked_room.word_ends_at is not None
        if timer_running:
            server_remaining = max(0.0, (locked_room.word_ends_at - now).total_seconds())
        else:
            server_remaining = cap

        message, points = score_answer(locked_room.syllables, submitted_word)
        if message != "Valid":
            resume = _reconcile_remaining(server_remaining, held_remaining, cap)
            # Put the remaining time back after validation. A later "arm"
            # must not restart the clock from the full duration.
            locked_room.word_ends_at = timezone.now() + timedelta(seconds=resume)
            locked_room.save(update_fields=["word_ends_at"])
            room.word_ends_at = locked_room.word_ends_at
            return message, 0, False, resume

        room_settings = _room_settings(locked_room)
        no_reuse = not _reuse_allowed(room_settings)
        if no_reuse and _already_submitted(locked_room.used_words, submitted_word):
            resume = _reconcile_remaining(server_remaining, held_remaining, cap)
            locked_room.word_ends_at = timezone.now() + timedelta(seconds=resume)
            locked_room.save(update_fields=["word_ends_at"])
            room.word_ends_at = locked_room.word_ends_at
            return "Already used that word", 0, False, resume

        if no_reuse:
            locked_room.used_words = _remember_word(
                locked_room.used_words, submitted_word
            )
        awarded = _award(points, room_settings)
        locked_player.points += awarded
        if _room_mode(locked_room) == "vs":
            _restore_lives_from_points(locked_player, room_lives(locked_room))
        locked_player.last_answered_round = locked_room.round
        locked_player.save(
            update_fields=["points", "lives", "lives_restored", "last_answered_round"]
        )

        _advance_room_word(locked_room, timezone.now())
        locked_room.turn_index = _advance_turn_index(
            locked_room, players, current_index
        )
        locked_room.save(
            update_fields=[
                "word",
                "syllables",
                "word_queue",
                "round",
                "used_words",
                "failed_players",
                "turn_index",
                "word_dealt_at",
                "word_ends_at",
            ]
        )

        _sync_room_turn(room, locked_room, player, locked_player)
        return message, awarded, True, None


def arm_room_timer(room, player, expected_round) -> bool:
    """Start the shared word clock for the player whose turn it is."""
    with transaction.atomic():
        locked_room = type(room).objects.select_for_update().get(pk=room.pk)
        locked_player = type(player).objects.select_for_update().get(pk=player.pk)
        if locked_room.status != "active":
            room.refresh_from_db()
            return False
        try:
            if int(expected_round) != locked_room.round:
                room.refresh_from_db()
                return False
        except (TypeError, ValueError):
            room.refresh_from_db()
            return False

        players = list(locked_room.players.all())
        current_player, _index = _current_turn(locked_room, players)
        if current_player is None or current_player.pk != locked_player.pk:
            room.refresh_from_db()
            return False
        if locked_room.word_ends_at is not None:
            room.word_ends_at = locked_room.word_ends_at
            return True

        duration = float(_room_settings(locked_room)["word_seconds"])
        now = timezone.now()
        if locked_room.started_at is not None and now < locked_room.started_at:
            now = locked_room.started_at
        locked_room.word_ends_at = now + timedelta(seconds=duration)
        fields = ["word_ends_at"]
        if locked_room.ends_at is not None:
            # Co-op's team clock waits for the word too, like each word clock.
            paused = _pause_seconds(locked_room.word_dealt_at, now)
            if paused > 0:
                locked_room.ends_at = locked_room.ends_at + timedelta(seconds=paused)
                fields.append("ends_at")
        locked_room.save(update_fields=fields)
        room.word_ends_at = locked_room.word_ends_at
        room.ends_at = locked_room.ends_at
        return True


def timeout_room(room, player, expected_round) -> bool:
    """Apply a timeout requested by the player who can see the clock at zero."""
    with transaction.atomic():
        locked_room = type(room).objects.select_for_update().get(pk=room.pk)
        if locked_room.status != "active":
            room.refresh_from_db()
            return False
        try:
            if int(expected_round) != locked_room.round:
                # Already moved on. The caller should broadcast the current state.
                room.refresh_from_db()
                return True
        except (TypeError, ValueError):
            room.refresh_from_db()
            return False

        now = timezone.now()
        if locked_room.started_at is not None and now < locked_room.started_at:
            room.refresh_from_db()
            return False
        if locked_room.word_ends_at is not None:
            remaining = (locked_room.word_ends_at - now).total_seconds()
            if remaining > CLIENT_TIMER_SKEW_SECONDS:
                room.refresh_from_db()
                return False

        players = list(locked_room.players.select_for_update().order_by("joined_at", "id"))
        current_player, _index = _current_turn(locked_room, players)
        if current_player is None or current_player.pk != player.pk:
            room.refresh_from_db()
            return False

        # The clock is done. Reuse the same life / turn rules as a natural expiry.
        locked_room.word_ends_at = now
        locked_room.save(update_fields=["word_ends_at"])

    room.word_ends_at = now
    return refresh_room(room, timezone.now())
