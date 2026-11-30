"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useParams, useRouter } from "next/navigation";
import styles from "../../game.module.css";
import LoadingScreen from "../../../components/LoadingScreen";
import {
  ApiError,
  clearRoomCredentials,
  formatScore,
  getMultiState,
  joinMultiRoom,
  loadRoomCredentials,
  multiWebSocketUrl,
  parseMultiMessage,
  saveRoomCredentials,
  secondsFromDeadline,
  startMultiRoom,
  type MultiPlayer,
  type MultiState,
  type RoomCredentials,
} from "../../../lib/api";

type Connection = "connecting" | "connected" | "reconnecting";

function messageFrom(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return fallback;
}

function hearts(lives: number): string {
  const count = Math.max(0, Math.min(3, lives));
  return "♥".repeat(count) + "♡".repeat(3 - count);
}

function PlayerRow({ player }: { player: MultiPlayer }) {
  return (
    <li className={styles.playerRow}>
      <span className={styles.playerName}>
        {player.name}
        {player.is_host && <span className={styles.hostBadge}>Host</span>}
        {player.is_you && <span className={styles.youBadge}>You</span>}
      </span>
      <span className={styles.lives} aria-label={`${player.lives} lives remaining`}>
        {hearts(player.lives)}
      </span>
      <span className={styles.pointsLabel}>
        {player.points} pts · {formatScore(player.score_per_minute)}/min
      </span>
      <span
        className={styles.connectionDot}
        title={player.connected ? "Connected" : "Disconnected"}
        aria-label={player.connected ? "Connected" : "Disconnected"}
      >
        {player.connected ? "●" : "○"}
      </span>
    </li>
  );
}

function SharedWord({ state }: { state: MultiState }) {
  const last = state.last_syllable;
  const splitAt = state.word.length - last.length;
  const canHighlight =
    state.settings.highlight_last &&
    last.length > 0 &&
    splitAt >= 0 &&
    state.word.slice(splitAt).toLowerCase() === last.toLowerCase();

  return (
    <div className={styles.gameOldWordContainer} aria-label={`Starting word: ${state.word}`}>
      {canHighlight ? (
        <>
          {state.word.slice(0, splitAt)}
          <span className={styles.highlightedSyllable}>{state.word.slice(splitAt)}</span>
        </>
      ) : (
        state.word
      )}
    </div>
  );
}

export default function MultiGame() {
  const params = useParams<{ code: string }>();
  const routeCode = params.code;
  const router = useRouter();

  const [credentials, setCredentials] = useState<RoomCredentials | null | undefined>(undefined);
  const [state, setState] = useState<MultiState | null>(null);
  const [loadError, setLoadError] = useState("");

  const [joinCode, setJoinCode] = useState(routeCode);
  const [joinName, setJoinName] = useState("");
  const [joinError, setJoinError] = useState("");
  const [joining, setJoining] = useState(false);

  const [connection, setConnection] = useState<Connection>("connecting");
  const [feedback, setFeedback] = useState("");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const socketRef = useRef<WebSocket | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  const token = credentials?.token ?? null;
  const roomCode = state?.code ?? routeCode;
  const me = useMemo(
    () => state?.players.find((player) => player.is_you) ?? null,
    [state],
  );
  const leaderboard = useMemo(
    () => [...(state?.players ?? [])].sort((a, b) => b.points - a.points),
    [state],
  );
  const status = state?.status;

  // Credentials stay in sessionStorage (never in the URL), so refresh resumes the room.
  useEffect(() => {
    let cancelled = false;
    // Defer reading sessionStorage so the prerendered shell and first client render match.
    queueMicrotask(() => {
      if (!cancelled) setCredentials(loadRoomCredentials(routeCode));
    });
    return () => {
      cancelled = true;
    };
  }, [routeCode]);

  const refreshState = useCallback(async () => {
    if (!token || !roomCode) return;
    try {
      const next = await getMultiState(roomCode, token);
      setState(next);
      setLoadError("");
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        (cause.status === 401 || cause.status === 403 || cause.status === 404)
      ) {
        clearRoomCredentials(roomCode);
        setCredentials(null);
        setState(null);
        setLoadError(cause.message);
        return;
      }
      setLoadError(messageFrom(cause, "Could not load the room."));
    }
  }, [roomCode, token]);

  useEffect(() => {
    if (!token || credentials === undefined) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void refreshState();
    });
    return () => {
      cancelled = true;
    };
  }, [credentials, token, refreshState]);

  // WebSocket is the primary source of state, with backoff and a state re-fetch on reconnect.
  useEffect(() => {
    if (!token || !roomCode) return;
    let disposed = false;
    let attempt = 0;
    let reconnectTimer: number | undefined;
    let socket: WebSocket | null = null;

    const connect = () => {
      if (disposed) return;
      setConnection(attempt === 0 ? "connecting" : "reconnecting");

      try {
        socket = new WebSocket(multiWebSocketUrl(roomCode, token));
      } catch {
        scheduleReconnect();
        return;
      }
      socketRef.current = socket;

      socket.addEventListener("open", () => {
        if (disposed) return;
        attempt = 0;
        setConnection("connected");
        void refreshState();
      });

      socket.addEventListener("message", (event: MessageEvent<unknown>) => {
        if (disposed || typeof event.data !== "string") return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data) as unknown;
        } catch {
          return;
        }
        const message = parseMultiMessage(parsed);
        if (!message) return;
        if (message.type === "state") {
          setState(message.state);
          if (message.state.status !== "active") {
            setBusy(false);
            setInput("");
          }
        } else if (message.type === "answer_result") {
          setFeedback(
            message.points > 0 ? `${message.message} +${message.points} pts` : message.message,
          );
        } else {
          setFeedback(message.message);
          setBusy(false);
        }
      });

      socket.addEventListener("close", () => {
        if (disposed) return;
        setConnection("reconnecting");
        socketRef.current = null;
        scheduleReconnect();
      });

      socket.addEventListener("error", () => {
        if (!disposed) socket?.close();
      });
    };

    function scheduleReconnect() {
      if (disposed) return;
      const delay = Math.min(10_000, 1_000 * 2 ** Math.min(attempt, 4));
      attempt += 1;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(connect, delay);
    }

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      socket?.close();
      socketRef.current = null;
    };
  }, [roomCode, token, refreshState]);

  // If the socket is down, HTTP polling keeps the room usable until it reconnects.
  useEffect(() => {
    if (!token || connection === "connected") return;
    const timer = window.setInterval(() => void refreshState(), 3000);
    return () => window.clearInterval(timer);
  }, [token, connection, refreshState]);

  useEffect(() => {
    if (status !== "active") return;
    const timer = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [status]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  async function join(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = joinCode.trim();
    const name = joinName.trim();
    if (!code || !name) {
      setJoinError("Enter a room code and your name.");
      return;
    }

    setJoinError("");
    setLoadError("");
    setJoining(true);
    try {
      const result = await joinMultiRoom(code, name);
      saveRoomCredentials(result.code, { token: result.token, name });
      setState(result.state);
      setCredentials({ token: result.token, name });
      if (result.code !== routeCode) router.replace(`/game/multi/${result.code}`);
    } catch (cause) {
      setJoinError(messageFrom(cause, "Could not join that room."));
    } finally {
      setJoining(false);
    }
  }

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(roomCode);
      setCopied(true);
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  async function start() {
    if (!token || !me?.is_host || busy) return;
    setBusy(true);
    try {
      setState(await startMultiRoom(roomCode, token));
    } catch (cause) {
      setFeedback(messageFrom(cause, "Could not start the game."));
    } finally {
      setBusy(false);
    }
  }

  function restart() {
    const socket = socketRef.current;
    if (!me?.is_host || busy) return;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setFeedback("Reconnecting to the room…");
      return;
    }

    setFeedback("");
    setBusy(true);
    socket.send(JSON.stringify({ type: "restart" }));
  }

  function submitWord() {
    const word = input.trim();
    const socket = socketRef.current;
    if (
      !word ||
      status !== "active" ||
      !socket ||
      socket.readyState !== WebSocket.OPEN
    ) {
      setFeedback("Reconnecting to the room…");
      return;
    }
    socket.send(JSON.stringify({ type: "submit", word, round: state?.round ?? 0 }));
    setInput("");
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submitWord();
  }

  if (credentials === undefined) {
    return (
      <LoadingScreen
        label="Loading the room…"
        detail="Checking your saved spot in the lobby"
      />
    );
  }

  if (!credentials || !token) {
    return (
      <main className={styles.game}>
        <div className={`${styles.gameSettings} ${styles.statusPanel}`}>
          <h1 className={styles.menuTitle}>Join a room</h1>
          <p>Save your spot using the room code and a name.</p>
          {(joinError || loadError) && (
            <p className={`${styles.gameErrMsg} ${styles.feedbackError}`} role="alert">
              {joinError || loadError}
            </p>
          )}
          <form className={styles.joinForm} onSubmit={(event) => void join(event)}>
            <label className={styles.menuField} htmlFor="multi-join-code">
              Room code
              <input
                id="multi-join-code"
                type="text"
                maxLength={12}
                value={joinCode}
                autoComplete="off"
                onChange={(event) => setJoinCode(event.target.value)}
              />
            </label>
            <label className={styles.menuField} htmlFor="multi-join-name">
              Your name
              <input
                id="multi-join-name"
                type="text"
                maxLength={30}
                value={joinName}
                autoComplete="nickname"
                onChange={(event) => setJoinName(event.target.value)}
              />
            </label>
            <button className={styles.gameResetButton} type="submit" disabled={joining}>
              {joining ? "Joining…" : "Join room"}
            </button>
          </form>
          <button className={styles.menuBackButton} onClick={() => router.push("/game")}>
            ← Menu
          </button>
        </div>
      </main>
    );
  }

  if (!state) {
    if (!loadError) {
      return (
        <LoadingScreen
          label="Connecting to the room…"
          detail="Syncing the latest game state"
        />
      );
    }

    return (
      <main className={styles.game}>
        <div className={`${styles.gameSettings} ${styles.statusPanel}`}>
          <h1 className={styles.menuTitle}>Room unavailable</h1>
          <p>{loadError}</p>
          <div className={styles.gameActions}>
            <button className={styles.gameResetButton} onClick={() => void refreshState()}>
              Try again
            </button>
            <button className={styles.secondaryButton} onClick={() => router.push("/game")}>
              Back to menu
            </button>
          </div>
        </div>
      </main>
    );
  }

  const gameRemaining = secondsFromDeadline(state.ends_at, state.remaining_seconds, now);
  const wordRemaining = secondsFromDeadline(state.word_ends_at, state.word_remaining_seconds, now);
  const wordPercent = Math.min(
    100,
    Math.max(0, (wordRemaining / Math.max(1, state.settings.word_seconds)) * 100),
  );
  const connectionLabel =
    connection === "connected"
      ? "Connected"
      : connection === "reconnecting"
        ? "Reconnecting…"
        : "Connecting…";
  const timer =
    status === "waiting" ? null : (
      <p className={`${styles.gameTimer} ${styles.multiTimer}`}>
        {gameRemaining.toFixed(1)}
      </p>
    );

  return (
    <main className={`${styles.game} ${styles.multiGame}`}>
      <button
        className={`${styles.menuBackButton} ${styles.cornerBackButton}`}
        onClick={() => router.push("/game")}
      >
        ← Menu
      </button>

      <header className={styles.multiHeader}>
        <h1 className={styles.roomTitle}>
          Room <span>{roomCode}</span>
        </h1>
        <button className={styles.copyButton} onClick={() => void copyCode()}>
          {copied ? "Copied!" : "Copy code"}
        </button>
        <span
          className={`${styles.connectionBadge} ${
            connection === "connected" ? styles.connectionOnline : styles.connectionOffline
          }`}
        >
          {connectionLabel}
        </span>
      </header>

      {status === "waiting" && (
        <section className={styles.multiPanel}>
          <h2>Waiting in the lobby</h2>
          <p>Share the room code with friends. The host starts the game when everyone is ready.</p>
          <h3 className={styles.sectionTitle}>Players</h3>
          <ul className={styles.playerList}>
            {state.players.map((player) => (
              <PlayerRow key={player.name} player={player} />
            ))}
          </ul>
          {me?.is_host ? (
            <button
              className={styles.gameResetButton}
              onClick={() => void start()}
              disabled={busy}
            >
              {busy ? "Starting…" : "Start game"}
            </button>
          ) : (
            <p>Waiting for the host to start…</p>
          )}
        </section>
      )}

      {status === "active" && (
        <div className={styles.multiLayout}>
          <div className={styles.multiMainColumn}>
            {timer}
            <section className={styles.gameMidContainer}>
            <p className={styles.gameErrMsg} role="status" aria-live="polite">
              {feedback}
            </p>

            <div className={styles.gameStats} aria-live="polite">
              <div className={styles.gameStat}>
                <span>Score/min</span>
                <strong>{formatScore(me?.score_per_minute ?? 0)}</strong>
              </div>
              <div className={styles.gameStat}>
                <span>Points</span>
                <strong>{me?.points ?? 0}</strong>
              </div>
              <div className={styles.gameStat}>
                <span>Lives</span>
                <strong className={styles.lives} aria-label={`${me?.lives ?? 0} lives`}>
                  {hearts(me?.lives ?? 0)}
                </strong>
              </div>
            </div>

            <SharedWord state={state} />

            <div
              className={styles.gameBarTrack}
              role="progressbar"
              aria-label="Time left for this word"
              aria-valuemin={0}
              aria-valuemax={state.settings.word_seconds}
              aria-valuenow={Number(wordRemaining.toFixed(1))}
            >
              <div className={styles.gameBar} style={{ width: `${wordPercent}%` }} />
            </div>

            <form className={styles.answerForm} onSubmit={submit}>
              <label className={styles.visuallyHidden} htmlFor="multi-answer">
                Enter a word starting with the highlighted syllable
              </label>
              <input
                id="multi-answer"
                className={styles.gameNewWordContainer}
                type="text"
                autoComplete="off"
                autoFocus
                placeholder="Type a word and press Enter..."
                value={input}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  submitWord();
                }}
              />
            </form>
            <p className={styles.roundLabel}>Press Enter to submit · Round {state.round}</p>
            </section>
          </div>

          <aside className={styles.multiPanel}>
            <h2 className={styles.sectionTitle}>Leaderboard</h2>
            <ol className={styles.leaderboard}>
              {leaderboard.map((player) => (
                <li
                  key={player.name}
                  className={`${styles.leaderRow} ${player.is_you ? styles.leaderYou : ""}`}
                >
                  <span className={styles.leaderRank}>{player.name}</span>
                  <span className={styles.leaderScore}>
                    {player.points} pts · {formatScore(player.score_per_minute)}/min ·{" "}
                    <span className={styles.lives} aria-label={`${player.lives} lives`}>
                      {hearts(player.lives)}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
            <p className={styles.rulesNote}>Only a word timeout costs a life. Wrong words do not.</p>
          </aside>
        </div>
      )}

      {status === "finished" && (
        <>
          {timer}
          <section className={styles.multiPanel}>
          <h2>Game over</h2>
          <p className={styles.winnerText}>Winner: {state.winner ?? "No one"}</p>
          <p className={styles.gameScore}>
            Your score/min:{" "}
            {formatScore(me?.final_score_per_minute ?? me?.score_per_minute ?? 0)}
          </p>
          <p className={styles.resultsDetail}>Your total score: {me?.points ?? 0}</p>
          <h3 className={styles.sectionTitle}>Final results</h3>
          <ol className={styles.leaderboard}>
            {leaderboard.map((player) => (
              <li
                key={player.name}
                className={`${styles.leaderRow} ${player.is_you ? styles.leaderYou : ""}`}
              >
                <span className={styles.leaderRank}>{player.name}</span>
                <span className={styles.leaderScore}>
                  Score/min:{" "}
                  {formatScore(player.final_score_per_minute ?? player.score_per_minute)} · Total
                  score: {player.points}
                </span>
              </li>
            ))}
          </ol>
          <div className={styles.gameActions}>
            {me?.is_host ? (
              <button className={styles.gameResetButton} onClick={restart} disabled={busy}>
                {busy ? "Restarting…" : "Play again in this room"}
              </button>
            ) : (
              <p className={styles.rulesNote}>Waiting for the host to start another game…</p>
            )}
            <button className={styles.secondaryButton} onClick={() => router.push("/game")}>
              Back to menu
            </button>
          </div>
        </section>
        </>
      )}
    </main>
  );
}
