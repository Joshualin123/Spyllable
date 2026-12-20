import json
from datetime import timedelta
from unittest.mock import patch

from asgiref.testing import ApplicationCommunicator
from channels.db import database_sync_to_async
from channels.routing import URLRouter
from django.test import TestCase, TransactionTestCase
from django.utils import timezone

from . import game_logic
from .consumers import stop_ticker
from .models import Room, RoomPlayer, SingleSession
from .routing import websocket_urlpatterns


def post_json(client, path, payload):
    return client.post(path, data=json.dumps(payload), content_type="application/json")


class ScoringTests(TestCase):
    def test_score_answer(self):
        self.assertEqual(game_logic.score_answer(["in", "gre", "di", "ent"], "enter"), ("Valid", 2))
        self.assertEqual(game_logic.score_answer(["sur", "pass"], "passing"), ("Valid", 3))
        self.assertEqual(game_logic.score_answer(["tail"], "tailing"), ("Valid", 3))
        self.assertEqual(game_logic.score_answer(["tail"], "tails"), ("Valid", 1))
        self.assertEqual(game_logic.score_answer(["tail"], "tail"), ("Valid", 0))
        self.assertEqual(game_logic.score_answer(["in", "gre", "di", "ent"], "ent"), ("Valid", 0))
        self.assertEqual(game_logic.score_answer(["in", "gre", "di", "ent"], "banana"), ("in-gre-di-ent", 0))
        self.assertEqual(game_logic.score_answer(["in", "gre", "di", "ent"], ""), ("Word cannot be empty", 0))


class HealthTests(TestCase):
    def test_health_ok(self):
        response = self.client.get("/health/")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok"})

    def test_health_unavailable_when_database_fails(self):
        with patch("polls.session_views.connection.cursor", side_effect=Exception("db down")):
            response = self.client.get("/health/")
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json(), {"status": "unavailable"})


class SingleSessionTests(TestCase):
    def test_sessions_are_independent_and_score_is_per_minute(self):
        first = post_json(self.client, "/polls/single/", {"word_seconds": 5, "game_seconds": 60})
        second = post_json(self.client, "/polls/single/", {"word_seconds": 3, "game_seconds": 30})
        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 201)

        first_id = first.json()["id"]
        second_id = second.json()["id"]
        self.assertNotEqual(first_id, second_id)

        state = self.client.get(f"/polls/single/{first_id}/").json()
        self.assertEqual(state["status"], "waiting")
        self.assertEqual(state["settings"]["game_seconds"], 60)
        self.assertTrue(state["settings"]["highlight_last"])
        self.assertEqual(state["score_per_minute"], 0)

        self.assertEqual(self.client.post(f"/polls/single/{first_id}/start/").status_code, 200)
        session = SingleSession.objects.get(pk=first_id)
        session.word = "ingredient"
        session.syllables = ["in", "gre", "di", "ent"]
        session.save(update_fields=["word", "syllables"])

        answer = post_json(self.client, f"/polls/single/{first_id}/answer/", {"word": "enter"})
        self.assertEqual(answer.status_code, 200)
        self.assertEqual(answer.json()["points"], 2)
        self.assertGreater(answer.json()["state"]["score_per_minute"], 0)
        self.assertEqual(SingleSession.objects.get(pk=first_id).points, 2)
        self.assertEqual(SingleSession.objects.get(pk=second_id).points, 0)

        invalid = post_json(self.client, f"/polls/single/{first_id}/answer/", {"word": "banana"})
        self.assertEqual(invalid.status_code, 400)
        self.assertEqual(invalid.json()["points"], 0)
        self.assertEqual(SingleSession.objects.get(pk=first_id).points, 2)

        session = SingleSession.objects.get(pk=first_id)
        now = timezone.now()
        session.started_at = now - timedelta(seconds=60)  # a complete one-minute game
        session.ends_at = now - timedelta(milliseconds=1)
        session.save(update_fields=["started_at", "ends_at"])
        finished = self.client.get(f"/polls/single/{first_id}/").json()
        self.assertEqual(finished["status"], "finished")
        self.assertEqual(finished["final_score_per_minute"], 2.0)

    def test_syllable_only_answer_advances_with_zero_points(self):
        created = post_json(self.client, "/polls/single/", {"word_seconds": 5, "game_seconds": 60})
        session_id = created.json()["id"]
        self.client.post(f"/polls/single/{session_id}/start/")
        session = SingleSession.objects.get(pk=session_id)
        session.word = "ingredient"
        session.syllables = ["in", "gre", "di", "ent"]
        session.save(update_fields=["word", "syllables"])

        answer = post_json(
            self.client, f"/polls/single/{session_id}/answer/", {"word": "ent"}
        )
        self.assertEqual(answer.status_code, 200)
        self.assertEqual(answer.json()["message"], "Valid")
        self.assertEqual(answer.json()["points"], 0)
        self.assertNotEqual(answer.json()["state"]["word"], "ingredient")
        self.assertEqual(SingleSession.objects.get(pk=session_id).points, 0)

    def test_next_word_clock_starts_only_when_armed_and_words_are_preloaded(self):
        created = post_json(self.client, "/polls/single/", {"word_seconds": 5, "game_seconds": 60})
        session_id = created.json()["id"]
        session = SingleSession.objects.get(pk=session_id)
        self.assertGreaterEqual(len(session.word_queue), 1)

        started = self.client.post(f"/polls/single/{session_id}/start/")
        self.assertEqual(started.status_code, 200)
        self.assertIsNone(started.json()["word_ends_at"])
        self.assertFalse(started.json()["word_timer_running"])
        self.assertEqual(started.json()["word_remaining_seconds"], 5)

        armed = post_json(self.client, f"/polls/single/{session_id}/arm/", {"round": 0})
        self.assertIsNotNone(armed.json()["word_ends_at"])
        self.assertGreater(armed.json()["word_remaining_seconds"], 4)

        session.word = "ingredient"
        session.syllables = ["in", "gre", "di", "ent"]
        session.save(update_fields=["word", "syllables"])
        rejected = post_json(
            self.client,
            f"/polls/single/{session_id}/answer/",
            {"word": "banana", "remaining_seconds": 4.5},
        )
        self.assertEqual(rejected.status_code, 400)
        self.assertGreater(rejected.json()["resume_seconds"], 4)
        self.assertEqual(rejected.json()["state"]["word"], "ingredient")

        accepted = post_json(
            self.client, f"/polls/single/{session_id}/answer/", {"word": "enter"}
        )
        self.assertEqual(accepted.status_code, 200)
        self.assertIsNone(accepted.json()["state"]["word_ends_at"])
        self.assertNotEqual(accepted.json()["state"]["word"], "ingredient")

    def test_no_reuse_games_reject_a_repeated_answer(self):
        created = post_json(
            self.client,
            "/polls/single/",
            {"word_seconds": 10, "game_seconds": 120, "reuse_words": False},
        )
        session_id = created.json()["id"]
        self.client.post(f"/polls/single/{session_id}/start/")

        session = SingleSession.objects.get(pk=session_id)
        self.assertFalse(session.settings["reuse_words"])
        session.word = "ingredient"
        session.syllables = ["in", "gre", "di", "ent"]
        session.save(update_fields=["word", "syllables"])

        first = post_json(
            self.client, f"/polls/single/{session_id}/answer/", {"word": "enter"}
        )
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.json()["points"], 3)  # 2 base points at 1.3x
        self.assertEqual(first.json()["state"]["used_words"], ["enter"])

        session.refresh_from_db()
        round_after_first = session.round
        session.word = "ingredient"
        session.syllables = ["in", "gre", "di", "ent"]
        session.word_ends_at = None
        session.save(update_fields=["word", "syllables", "word_ends_at"])

        repeat = post_json(
            self.client, f"/polls/single/{session_id}/answer/", {"word": "Enter"}
        )
        self.assertEqual(repeat.status_code, 400)
        self.assertEqual(repeat.json()["message"], "Already used that word")
        self.assertEqual(repeat.json()["points"], 0)
        self.assertEqual(repeat.json()["state"]["used_words"], ["enter"])

        session.refresh_from_db()
        self.assertEqual(session.used_words, ["enter"])
        self.assertEqual(session.round, round_after_first)

    def test_repeated_answers_are_accepted_when_reuse_is_on(self):
        created = post_json(
            self.client, "/polls/single/", {"word_seconds": 10, "game_seconds": 120}
        )
        session_id = created.json()["id"]
        self.client.post(f"/polls/single/{session_id}/start/")

        for _attempt in range(2):
            session = SingleSession.objects.get(pk=session_id)
            self.assertTrue(session.settings["reuse_words"])
            session.word = "ingredient"
            session.syllables = ["in", "gre", "di", "ent"]
            session.word_ends_at = None
            session.save(update_fields=["word", "syllables", "word_ends_at"])

            answer = post_json(
                self.client, f"/polls/single/{session_id}/answer/", {"word": "enter"}
            )
            self.assertEqual(answer.status_code, 200)
            self.assertEqual(answer.json()["points"], 2)

        # Games that allow repeats do not store or show a used-word list.
        self.assertEqual(answer.json()["state"]["used_words"], [])


class MultiRoomTests(TestCase):
    def setUp(self):
        created = post_json(
            self.client,
            "/polls/multi/",
            {"name": "Host", "word_seconds": 5, "game_seconds": 60},
        )
        self.code = created.json()["code"]
        self.host_token = created.json()["token"]
        joined = post_json(self.client, "/polls/multi/join/", {"code": self.code, "name": "Guest"})
        self.guest_token = joined.json()["token"]

    def test_only_host_can_start(self):
        non_host = post_json(
            self.client,
            f"/polls/multi/{self.code}/start/",
            {"token": self.guest_token},
        )
        self.assertEqual(non_host.status_code, 403)

        started = post_json(
            self.client, f"/polls/multi/{self.code}/start/", {"token": self.host_token}
        )
        self.assertEqual(started.status_code, 200)
        self.assertEqual(started.json()["status"], "active")
        self.assertEqual(len(started.json()["players"]), 2)

    def test_solo_room_keeps_playing_until_lives_run_out(self):
        created = post_json(
            self.client,
            "/polls/multi/",
            {"name": "Solo", "word_seconds": 5, "game_seconds": 60},
        )
        code = created.json()["code"]
        token = created.json()["token"]
        post_json(self.client, f"/polls/multi/{code}/start/", {"token": token})
        room = Room.objects.get(code=code)

        for expected_lives in (2, 1):
            room.word_ends_at = timezone.now() - timedelta(seconds=1)
            room.save(update_fields=["word_ends_at"])
            game_logic.refresh_room(room)

            room.refresh_from_db()
            self.assertEqual(RoomPlayer.objects.get(token=token).lives, expected_lives)
            self.assertEqual(room.status, "active")

        room.word_ends_at = timezone.now() - timedelta(seconds=1)
        room.save(update_fields=["word_ends_at"])
        game_logic.refresh_room(room)

        room.refresh_from_db()
        self.assertEqual(RoomPlayer.objects.get(token=token).lives, 0)
        self.assertEqual(room.status, "finished")
        self.assertEqual(room.winner, "")

    def test_finished_room_can_be_restarted(self):
        post_json(self.client, f"/polls/multi/{self.code}/start/", {"token": self.host_token})
        room = Room.objects.get(code=self.code)
        now = timezone.now()
        room.status = "finished"
        room.finished_at = now
        room.winner = "Host"
        room.round = 7
        room.save(update_fields=["status", "finished_at", "winner", "round"])
        RoomPlayer.objects.filter(room=room).update(
            points=12, lives=1, last_answered_round=7
        )

        self.assertTrue(game_logic.restart_room(room))
        room.refresh_from_db()
        self.assertEqual(room.status, "waiting")
        self.assertEqual(room.round, 0)
        self.assertEqual(room.winner, "")
        self.assertIsNone(room.started_at)
        self.assertIsNone(room.ends_at)
        self.assertIsNone(room.word_ends_at)
        self.assertIsNone(room.finished_at)
        for player in room.players.all():
            self.assertEqual(player.points, 0)
            self.assertEqual(player.lives, 3)
            self.assertEqual(player.lives_restored, 0)
            self.assertEqual(player.last_answered_round, -1)
        self.assertFalse(game_logic.restart_room(room))

    def test_vs_turns_and_timeouts_follow_the_rules(self):
        post_json(self.client, f"/polls/multi/{self.code}/start/", {"token": self.host_token})
        room = Room.objects.get(code=self.code)
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.save(update_fields=["word", "syllables"])

        host = RoomPlayer.objects.get(token=self.host_token)
        guest = RoomPlayer.objects.get(token=self.guest_token)

        # Only the current player may answer.
        message, points, changed, _resume = game_logic.submit_room_answer(
            room, guest, "enter", room.round
        )
        self.assertEqual((points, changed), (0, False))
        self.assertIn("Host", message)

        # A wrong word is just an error. It never costs a life or ends the turn.
        message, points, changed, _resume = game_logic.submit_room_answer(
            room, host, "banana", room.round
        )
        self.assertEqual((points, changed), (0, False))
        self.assertNotEqual(message, "Valid")
        host.refresh_from_db()
        self.assertEqual(host.lives, 3)

        # A valid answer advances the word and passes the turn.
        message, points, changed, _resume = game_logic.submit_room_answer(
            room, host, "enter", room.round
        )
        self.assertEqual((message, points, changed), ("Valid", 2, True))
        room.refresh_from_db()
        self.assertEqual(room.turn_index, 1)

        # A timeout removes one life and keeps the same word for the next player.
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.word_ends_at = timezone.now() - timedelta(seconds=1)
        room.save(update_fields=["word", "syllables", "word_ends_at"])
        self.assertTrue(game_logic.refresh_room(room))
        room.refresh_from_db()
        guest.refresh_from_db()
        host.refresh_from_db()
        self.assertEqual(guest.lives, 2)
        self.assertEqual(host.lives, 3)
        self.assertEqual(room.word, "ingredient")
        self.assertEqual(room.turn_index, 0)
        self.assertEqual(room.status, "active")

    def test_syllable_only_answer_passes_turn_with_zero_points(self):
        post_json(self.client, f"/polls/multi/{self.code}/start/", {"token": self.host_token})
        room = Room.objects.get(code=self.code)
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.save(update_fields=["word", "syllables"])
        host = RoomPlayer.objects.get(token=self.host_token)

        message, points, changed, _resume = game_logic.submit_room_answer(
            room, host, "ent", room.round
        )
        self.assertEqual((message, points, changed), ("Valid", 0, True))
        room.refresh_from_db()
        host.refresh_from_db()
        self.assertEqual(room.turn_index, 1)
        self.assertNotEqual(room.word, "ingredient")
        self.assertEqual(host.points, 0)

    def test_100_points_restores_a_life_and_points_bank_at_full_lives(self):
        post_json(self.client, f"/polls/multi/{self.code}/start/", {"token": self.host_token})
        room = Room.objects.get(code=self.code)
        host = RoomPlayer.objects.get(token=self.host_token)
        RoomPlayer.objects.filter(pk=host.pk).update(points=98)
        host.refresh_from_db()
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.save(update_fields=["word", "syllables"])

        message, points, changed, _resume = game_logic.submit_room_answer(
            room, host, "enter", room.round
        )
        self.assertEqual((message, points, changed), ("Valid", 2, True))
        host.refresh_from_db()
        self.assertEqual(host.points, 100)
        self.assertEqual(host.lives, 3)
        self.assertEqual(host.lives_restored, 0)

        # At full lives the 100 points stay banked until a life is lost.
        room.refresh_from_db()
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.turn_index = 0
        room.word_ends_at = timezone.now() - timedelta(seconds=1)
        room.save(update_fields=["word", "syllables", "turn_index", "word_ends_at"])
        self.assertTrue(game_logic.refresh_room(room))
        host.refresh_from_db()
        self.assertEqual(host.lives, 3)
        self.assertEqual(host.lives_restored, 1)

        # Missing lives are restored as soon as the milestone is reached.
        RoomPlayer.objects.filter(pk=host.pk).update(lives=1, points=100, lives_restored=0)
        host.refresh_from_db()
        room.refresh_from_db()
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.turn_index = 0
        room.word_ends_at = None
        room.save(update_fields=["word", "syllables", "turn_index", "word_ends_at"])
        message, points, changed, _resume = game_logic.submit_room_answer(
            room, host, "enter", room.round
        )
        self.assertEqual((message, points, changed), ("Valid", 2, True))
        host.refresh_from_db()
        self.assertEqual(host.points, 102)
        self.assertEqual(host.lives, 2)
        self.assertEqual(host.lives_restored, 1)

    def test_coop_uses_a_shared_timer_and_never_costs_lives(self):
        created = post_json(
            self.client,
            "/polls/multi/",
            {
                "name": "Host",
                "word_seconds": 5,
                "game_seconds": 30,
                "mode": "coop",
            },
        )
        code = created.json()["code"]
        host_token = created.json()["token"]
        joined = post_json(self.client, "/polls/multi/join/", {"code": code, "name": "Guest"})
        guest_token = joined.json()["token"]
        post_json(self.client, f"/polls/multi/{code}/start/", {"token": host_token})

        room = Room.objects.get(code=code)
        self.assertEqual(room.settings["mode"], "coop")
        self.assertIsNotNone(room.ends_at)
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.word_ends_at = timezone.now() - timedelta(seconds=1)
        room.save(update_fields=["word", "syllables", "word_ends_at"])

        self.assertTrue(game_logic.refresh_room(room))
        room.refresh_from_db()
        self.assertEqual(room.status, "active")
        self.assertEqual(room.word, "ingredient")
        self.assertEqual(room.turn_index, 1)
        for player in room.players.all():
            self.assertEqual(player.lives, 3)

        room.ends_at = timezone.now() - timedelta(seconds=1)
        room.save(update_fields=["ends_at"])
        self.assertTrue(game_logic.refresh_room(room))
        room.refresh_from_db()
        self.assertEqual(room.status, "finished")
        self.assertEqual(room.winner, "Team")

    def test_custom_lives_are_applied_and_restored_on_restart(self):
        created = post_json(
            self.client,
            "/polls/multi/",
            {"name": "Host", "mode": "vs", "lives": 5},
        )
        code = created.json()["code"]
        token = created.json()["token"]
        post_json(self.client, "/polls/multi/join/", {"code": code, "name": "Guest"})
        self.assertEqual(
            list(RoomPlayer.objects.filter(room__code=code).values_list("lives", flat=True)),
            [5, 5],
        )

        post_json(self.client, f"/polls/multi/{code}/start/", {"token": token})
        room = Room.objects.get(code=code)
        room.status = "finished"
        room.finished_at = timezone.now()
        room.save(update_fields=["status", "finished_at"])
        RoomPlayer.objects.filter(room=room).update(lives=1, points=8)

        self.assertTrue(game_logic.restart_room(room))
        self.assertEqual(
            list(RoomPlayer.objects.filter(room=room).values_list("lives", flat=True)),
            [5, 5],
        )


    def test_no_reuse_room_rejects_an_answer_used_by_another_player(self):
        created = post_json(
            self.client,
            "/polls/multi/",
            {"name": "Host", "mode": "vs", "reuse_words": False, "word_seconds": 10},
        )
        code = created.json()["code"]
        token = created.json()["token"]
        post_json(self.client, "/polls/multi/join/", {"code": code, "name": "Guest"})
        post_json(self.client, f"/polls/multi/{code}/start/", {"token": token})

        room = Room.objects.get(code=code)
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.save(update_fields=["word", "syllables"])
        host = RoomPlayer.objects.get(token=token)
        guest = RoomPlayer.objects.get(room=room, name="Guest")

        message, points, changed, _resume = game_logic.submit_room_answer(
            room, host, "enter", room.round
        )
        self.assertEqual((message, points, changed), ("Valid", 3, True))
        room.refresh_from_db()
        self.assertEqual(room.used_words, ["enter"])

        # The same word is offered to the next player, but it is already taken.
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.word_ends_at = None
        room.save(update_fields=["word", "syllables", "word_ends_at"])
        guest.refresh_from_db()

        message, points, changed, _resume = game_logic.submit_room_answer(
            room, guest, "enter", room.round
        )
        self.assertEqual((message, points, changed), ("Already used that word", 0, False))
        room.refresh_from_db()
        self.assertEqual(room.used_words, ["enter"])
        self.assertEqual(room.turn_index, 1)


class MultiWebSocketTests(TransactionTestCase):
    async def test_answer_result_and_state_are_broadcast(self):
        created = await database_sync_to_async(post_json)(
            self.client, "/polls/multi/", {"name": "Host", "word_seconds": 5, "game_seconds": 60}
        )
        code = created.json()["code"]
        token = created.json()["token"]

        await database_sync_to_async(self._prepare_room)(code)
        await database_sync_to_async(post_json)(
            self.client, f"/polls/multi/{code}/start/", {"token": token}
        )

        communicator = ApplicationCommunicator(
            URLRouter(websocket_urlpatterns),
            {
                "type": "websocket",
                "path": f"/ws/multi/{code}/",
                "query_string": f"token={token}".encode(),
                "headers": [],
                "subprotocols": [],
                "client": ("127.0.0.1", 1234),
                "server": ("testserver", 8000),
                "scheme": "ws",
            },
        )

        try:
            await communicator.send_input({"type": "websocket.connect"})
            accepted = await communicator.receive_output(timeout=3)
            self.assertEqual(accepted["type"], "websocket.accept")

            initial = await self._receive_type(communicator, "state")
            self.assertTrue(initial["state"]["players"][0]["is_you"])

            await communicator.send_input(
                {
                    "type": "websocket.receive",
                    "text": json.dumps({"type": "submit", "word": "enter", "round": 0}),
                }
            )
            result = await self._receive_type(communicator, "answer_result")
            self.assertEqual(result["points"], 2)

            state = await self._receive_type(communicator, "state")
            self.assertEqual(state["state"]["players"][0]["points"], 2)
        finally:
            await communicator.send_input({"type": "websocket.disconnect", "code": 1000})
            await communicator.wait()
            await stop_ticker(code)

    async def test_host_can_restart_finished_room_over_websocket(self):
        created = await database_sync_to_async(post_json)(
            self.client, "/polls/multi/", {"name": "Host", "word_seconds": 5, "game_seconds": 60}
        )
        code = created.json()["code"]
        token = created.json()["token"]
        await database_sync_to_async(self._prepare_finished_room)(code)

        communicator = ApplicationCommunicator(
            URLRouter(websocket_urlpatterns),
            {
                "type": "websocket",
                "path": f"/ws/multi/{code}/",
                "query_string": f"token={token}".encode(),
                "headers": [],
                "subprotocols": [],
                "client": ("127.0.0.1", 1234),
                "server": ("testserver", 8000),
                "scheme": "ws",
            },
        )

        try:
            await communicator.send_input({"type": "websocket.connect"})
            accepted = await communicator.receive_output(timeout=3)
            self.assertEqual(accepted["type"], "websocket.accept")

            await communicator.send_input(
                {
                    "type": "websocket.receive",
                    "text": json.dumps({"type": "restart"}),
                }
            )

            restarted = None
            for _ in range(12):
                state = await self._receive_type(communicator, "state")
                if state["state"]["status"] == "waiting":
                    restarted = state["state"]
                    break
            self.assertIsNotNone(restarted)
            self.assertEqual(restarted["round"], 0)
            self.assertFalse(restarted["winner"])
            self.assertTrue(all(player["lives"] == 3 for player in restarted["players"]))
        finally:
            await communicator.send_input({"type": "websocket.disconnect", "code": 1000})
            await communicator.wait()
            await stop_ticker(code)

    def _prepare_finished_room(self, code):
        room = Room.objects.get(code=code)
        now = timezone.now()
        room.status = "finished"
        room.started_at = now - timedelta(seconds=10)
        room.ends_at = now
        room.word_ends_at = now
        room.finished_at = now
        room.winner = "Host"
        room.round = 4
        room.save(
            update_fields=[
                "status",
                "started_at",
                "ends_at",
                "word_ends_at",
                "finished_at",
                "winner",
                "round",
            ]
        )
        room.players.update(points=9, lives=1, last_answered_round=4)

    def _prepare_room(self, code):
        room = Room.objects.get(code=code)
        room.word = "ingredient"
        room.syllables = ["in", "gre", "di", "ent"]
        room.save(update_fields=["word", "syllables"])

    @staticmethod
    async def _receive_type(communicator, message_type):
        for _ in range(12):
            message = await communicator.receive_output(timeout=3)
            if message.get("type") != "websocket.send":
                continue
            payload = json.loads(message["text"])
            if payload.get("type") == message_type:
                return payload
        raise AssertionError(f"Never received {message_type}")
