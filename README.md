# Spellabl
A game where you chain words together by their last syllables. A random word is generated, you must type a word which begins with the last syllable of the initial word. Get as many words as you can in the time limit.

## Game modes

- **Single player:** every game is a server-backed session with its own ID, word, timers and score, so any number of games can run concurrently in separate tabs or on different devices.
- **Multiplayer co-op:** players join a room by code over WebSockets and take turns. Everyone shares one game timer and one team score. A missed word passes the same word to the next player; there are no lives.
- **Multiplayer VS:** turns rotate with no overall game timer. Each player starts with the room's configured number of lives (default 3). Only a word-timer timeout costs the current player a life, and the next living player must answer the same word. The last player with lives wins. Invalid or wrongly-started words only show an error — they never cost a life.
- The host can restart a finished room from the results screen. State changes are broadcast to every connected player immediately, with a slow HTTP sync as a fallback.

Score is shown live as **points per minute** (points divided by elapsed playing time) and again as a final score/min when the game ends. The game-duration slider only sets how long solo and co-op games last; it does not change the score. Highlighting the final syllable is on by default; turning it off shows a 1.5× reference multiplier.

Repeated answers are allowed by default. Turned off (`reuse_words: false`), a word that was already accepted earlier in that game is rejected and listed in a *Used words* panel, and every scored word pays 1.3× points. Starting words are never restricted, so one can still appear twice.

## Backend endpoints

All endpoints are under `/polls/`:

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `single/` | Create a single-player session from `{word_seconds, game_seconds, highlight_last, show_reset, reuse_words}` |
| GET | `single/<id>/` | Read live session state |
| POST | `single/<id>/start/` | Start the countdown/game |
| POST | `single/<id>/answer/` | Submit `{word}` |
| POST | `single/<id>/skip/` | Draw a new word |
| POST | `multi/` | Create a room with `{name, word_seconds, game_seconds, highlight_last, reuse_words, mode, lives}` (`mode` is `coop` or `vs`) |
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
