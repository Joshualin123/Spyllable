import uuid

from django.db import models


class SessionStatus(models.TextChoices):
    WAITING = "waiting", "Waiting"
    ACTIVE = "active", "Active"
    FINISHED = "finished", "Finished"


class SingleSession(models.Model):
    """A single-player game. Each session has its own word, timer and score."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    settings = models.JSONField(default=dict)
    word = models.CharField(max_length=100)
    syllables = models.JSONField(default=list)
    # Answers already accepted, so a no-reuse game can reject them again.
    used_words = models.JSONField(default=list, blank=True)
    points = models.PositiveIntegerField(default=0)
    round = models.PositiveIntegerField(default=0)
    status = models.CharField(
        max_length=10, choices=SessionStatus.choices, default=SessionStatus.WAITING
    )
    created_at = models.DateTimeField(auto_now_add=True)
    started_at = models.DateTimeField(null=True, blank=True)
    ends_at = models.DateTimeField(null=True, blank=True)
    word_ends_at = models.DateTimeField(null=True, blank=True)
    # When the current word was dealt. The word clock stays stopped until the
    # client confirms the word is on screen, and this bounds how long that can wait.
    word_dealt_at = models.DateTimeField(null=True, blank=True)
    # Upcoming words already drawn, so dealing the next one does not query SQLite.
    word_queue = models.JSONField(default=list, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)

    def __str__(self) -> str:
        return f"Single session {self.id} ({self.status})"


class Room(models.Model):
    """A multiplayer game shared by several players."""

    code = models.CharField(max_length=8, unique=True)
    settings = models.JSONField(default=dict)
    word = models.CharField(max_length=100)
    syllables = models.JSONField(default=list)
    used_words = models.JSONField(default=list, blank=True)
    failed_players = models.JSONField(default=list, blank=True)
    round = models.PositiveIntegerField(default=0)
    turn_index = models.PositiveSmallIntegerField(default=0)
    status = models.CharField(
        max_length=10, choices=SessionStatus.choices, default=SessionStatus.WAITING
    )
    winner = models.CharField(max_length=40, blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    started_at = models.DateTimeField(null=True, blank=True)
    ends_at = models.DateTimeField(null=True, blank=True)
    word_ends_at = models.DateTimeField(null=True, blank=True)
    word_dealt_at = models.DateTimeField(null=True, blank=True)
    word_queue = models.JSONField(default=list, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)

    def __str__(self) -> str:
        return f"Room {self.code} ({self.status})"


class RoomPlayer(models.Model):
    """A player in a multiplayer room. Tokens identify a player without accounts."""

    room = models.ForeignKey(Room, related_name="players", on_delete=models.CASCADE)
    token = models.CharField(max_length=64, unique=True)
    name = models.CharField(max_length=40)
    lives = models.PositiveSmallIntegerField(default=3)
    lives_restored = models.PositiveSmallIntegerField(default=0)
    points = models.PositiveIntegerField(default=0)
    last_answered_round = models.IntegerField(default=-1)
    is_host = models.BooleanField(default=False)
    is_connected = models.BooleanField(default=False)
    joined_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["joined_at", "id"]

    def __str__(self) -> str:
        return f"{self.name} in {self.room.code}"
