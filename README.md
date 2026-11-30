# Syllabl
A game where you chain words together by their last syllables. A random word is generated, you must type a word which begins with the last syllable of the initial word. Get as many words as you can in the time limit.

## Game modes

- **Single player:** every game is a server-backed session with its own ID, word, timers and score, so any number of games can run concurrently in separate tabs or on different devices.
- **Multiplayer:** players join a room by code over WebSockets. Everyone sees the same word; a correct answer scores points for the player who submitted it. If a player lets the word timer expire, they lose one of their three lives. With two or more players, the last player with lives wins; a solo room keeps playing until its timer expires or its player runs out of lives. The host can restart a finished room from the results screen. Invalid or wrongly-started words only show an error — they never cost a life.

Score is shown live as **points per minute** (points divided by elapsed playing time) and again as a final score/min when the game ends. The game-duration slider only sets how long the game lasts; it no longer changes the score.

## Backend endpoints

All endpoints are under `/polls/`:

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `single/` | Create a single-player session from `{word_seconds, game_seconds, highlight_last, show_reset}` |
| GET | `single/<id>/` | Read live session state |
| POST | `single/<id>/start/` | Start the countdown/game |
| POST | `single/<id>/answer/` | Submit `{word}` |
| POST | `single/<id>/skip/` | Draw a new word |
| POST | `multi/` | Create a room with `{name, word_seconds, game_seconds, highlight_last}` |
| POST | `multi/join/` | Join with `{code, name}` |
| GET | `multi/<code>/` | Read room state |
| POST | `multi/<code>/start/` | Host starts the game with `{token}` |

Multiplayer WebSocket: `/ws/multi/<code>/?token=<token>`. Clients send `{"type":"submit","word":"...","round":N}` or `{"type":"restart"}` (host only, after a game finishes) and receive `state`, `answer_result` and `error` messages.

Before running locally, apply the new migrations:

```sh
python manage.py migrate
python manage.py test polls
```

The frontend defaults to the deployed backend. For local development, set `NEXT_PUBLIC_API_URL=http://localhost:8000` in `syllabl-front/.env.local` so both REST and WebSocket calls use your local server.

The default Channels layer is in-memory and needs a single server worker. Set `REDIS_URL` to use `channels_redis` when running multiple workers.

If a create-room or create-game request returns 404 on the deployed site, Render is still serving the old backend revision. Commit and push these changes, redeploy the Render web service, and let `build.sh` install the new requirements and run the migration. The frontend now shows a clearer message for that case.
