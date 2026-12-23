"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useParams, useRouter } from "next/navigation";
import styles from "../../game.module.css";
import BackendGate from "../../../components/BackendGate";
import LoadingScreen from "../../../components/LoadingScreen";
import { GameRules } from "../../../components/GameRules";
import { UsedWords } from "../../../components/UsedWords";
import { WordDisplay } from "../../../components/WordDisplay";
import {
  ApiError,
  clearRoomCredentials,
  formatScore,
  getMultiState,
  joinMultiRoom,
  leaveMultiRoom,
  loadRoomCredentials,
  multiWebSocketUrl,
  parseMultiMessage,
  saveRoomCredentials,
  secondsFromDeadline,
  serverClockOffset,
  startMultiRoom,
  type MultiPlayer,
  type MultiState,
  type RoomCredentials,
} from "../../../lib/api";

type Connection = "connecting" | "connected" | "reconnecting";

/** How often room state is re-fetched over HTTP while the socket is healthy. */
const SLOW_POLL_MS = 8000;
/** Fallback polling while the socket is down. */
const FAST_POLL_MS = 2500;
/** Reconnect backoff: doubles per attempt, up to a cap. */
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 10_000;
const MAX_BACKOFF_DOUBLINGS = 4;
/** Longest the team clock may wait for the server's waiting-time give-back. */
const TEAM_HOLD_LIMIT_MS = 5000;
/** Countdown shown on every client before the first word becomes playable. */
const START_COUNTDOWN_SECONDS = 3;
/** A submission with no reply must not lock the answer field forever. */
const SUBMIT_REPLY_TIMEOUT_MS = 8000;

const CONNECTION_LABEL: Record<Connection, string> = {
  connected: "Connected",
  reconnecting: "Reconnecting…",
  connecting: "Connecting…",
};

type FeedbackKind = "info" | "success" | "error";

interface Feedback {
  text: string;
  kind: FeedbackKind;
}

const NO_FEEDBACK: Feedback = { text: "", kind: "info" };

type Hold =
  | { kind: "timeout" }
  | { kind: "submit"; word: string; remaining: number };

function messageFrom(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return fallback;
}

function hearts(lives: number, maxLives = 3): string {
  const total = Math.max(1, Math.min(10, maxLives));
  const count = Math.max(0, Math.min(total, lives));
  return "♥".repeat(count) + "♡".repeat(total - count);
}

function PlayerRow({
  player,
  maxLives,
  showLives,
}: {
  player: MultiPlayer;
  maxLives: number;
  showLives: boolean;
}) {
  return (
    <li className={styles.playerRow}>
      <span className={styles.playerName}>
        {player.name}
        {player.is_host && <span className={styles.hostBadge}>Host</span>}
        {player.is_you && <span className={styles.youBadge}>You</span>}
      </span>
      {showLives && (
        <span className={styles.lives} aria-label={`${player.lives} lives remaining`}>
          {hearts(player.lives, maxLives)}
        </span>
      )}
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

function turnLabelFor(state: MultiState): string {
  if (state.is_your_turn) return "Your turn";
  if (state.current_turn) return `${state.current_turn}'s turn`;
  return "Waiting for the next turn";
}

function reconnectDelay(attempt: number): number {
  const doublings = Math.min(attempt, MAX_BACKOFF_DOUBLINGS);
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** doublings);
}

export default function MultiGame() {
  return (
    <BackendGate>
      <MultiGameRoom />
    </BackendGate>
  );
}

function MultiGameRoom() {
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
  const [feedback, setFeedback] = useState<Feedback>(NO_FEEDBACK);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [hold, setHold] = useState<Hold | null>(null);
  const [wordEndsAt, setWordEndsAt] = useState<number | null>(null);
  // The co-op team clock while a word loads and is armed. The server gives the
  // waiting time back when the word is armed, so holding the value from before
  // the wait keeps the clock from dipping and then jumping back up.
  const [teamClockHold, setTeamClockHold] = useState<number | null>(null);
  const [typingPreview, setTypingPreview] = useState<{
    name: string;
    text: string;
    round: number | null;
  } | null>(null);

  const socketRef = useRef<WebSocket | null>(null);
  const stateRef = useRef<MultiState | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const offsetRef = useRef(0);
  const clockKeyRef = useRef("");
  // Same offset as offsetRef, kept in state so render can draw the clocks.
  const [serverOffset, setServerOffset] = useState(0);
  // The visible team clock, kept for handlers that freeze it while a word loads.
  const gameRemainingRef = useRef(0);
  const wordEndsAtRef = useRef<number | null>(null);
  const holdRef = useRef<Hold | null>(null);
  const teamHoldRef = useRef<number | null>(null);
  const teamHoldTimerRef = useRef<number | undefined>(undefined);

  const token = credentials?.token ?? null;
  const roomCode = state?.code ?? routeCode;
  const me = useMemo(() => state?.players.find((player) => player.is_you) ?? null, [state]);
  const leaderboard = useMemo(
    () => [...(state?.players ?? [])].sort((a, b) => b.points - a.points),
    [state],
  );
  const status = state?.status;
  const mode = state?.mode ?? "vs";
  const maxLives = state?.settings.lives ?? 3;
  const startDeadline = state?.started_at ? Date.parse(state.started_at) : NaN;
  const countdownRaw = Number.isFinite(startDeadline)
    ? (startDeadline - (now - serverOffset)) / 1000
    : 0;
  const countdownLeft =
    status === "active"
      ? Math.min(START_COUNTDOWN_SECONDS, Math.max(0, countdownRaw))
      : 0;
  const countingDown = countdownLeft > 0;

  const releaseTeamClockHold = useCallback(() => {
    if (teamHoldTimerRef.current !== undefined) {
      window.clearTimeout(teamHoldTimerRef.current);
      teamHoldTimerRef.current = undefined;
    }
    if (teamHoldRef.current === null) return;
    teamHoldRef.current = null;
    setTeamClockHold(null);
  }, []);

  const startTeamClockHold = useCallback(() => {
    if (teamHoldRef.current === null) {
      teamHoldRef.current = gameRemainingRef.current;
      setTeamClockHold(teamHoldRef.current);
    }
    if (teamHoldTimerRef.current !== undefined) {
      window.clearTimeout(teamHoldTimerRef.current);
    }
    // Never leave the clock frozen if the arm broadcast never arrives.
    teamHoldTimerRef.current = window.setTimeout(releaseTeamClockHold, TEAM_HOLD_LIMIT_MS);
  }, [releaseTeamClockHold]);

  // Central state application keeps every transport (WS, REST, reconnect) in sync
  // and drops stale input and errors as soon as the turn or word changes.
  const applyState = useCallback((next: MultiState) => {
    const previous = stateRef.current;
    const offset = serverClockOffset(next.server_now);
    offsetRef.current = offset;
    setServerOffset(offset);
    if (previous && previous.word !== next.word) {
      // An error describes the word it was reported for; a new word makes it obsolete.
      setFeedback((current) => (current.kind === "error" ? NO_FEEDBACK : current));
    }
    const changedTurn =
      !previous ||
      previous.status !== next.status ||
      previous.round !== next.round ||
      previous.word !== next.word ||
      previous.current_turn !== next.current_turn;
    if (changedTurn) {
      setInput("");
      setTypingPreview(null);
      clockKeyRef.current = "";
      setWordEndsAt(null);
      holdRef.current = null;
      setHold(null);
      setBusy(false);
    }
    // The arm broadcast carries the given-back deadline, so the held clock can run again.
    if (next.word_ends_at || next.status !== "active") releaseTeamClockHold();
    stateRef.current = next;
    setState(next);
  }, [releaseTeamClockHold]);

  const clearRoom = useCallback((code: string, message: string) => {
    clearRoomCredentials(code);
    stateRef.current = null;
    setCredentials(null);
    setState(null);
    setLoadError(message);
  }, []);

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
      applyState(next);
      setLoadError("");
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        (cause.status === 401 || cause.status === 403 || cause.status === 404)
      ) {
        clearRoom(roomCode, cause.message);
        return;
      }
      setLoadError(messageFrom(cause, "Could not load the room."));
    }
  }, [applyState, clearRoom, roomCode, token]);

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

        switch (message.type) {
          case "state":
            applyState(message.state);
            if (message.state.status !== "active") {
              setBusy(false);
              setInput("");
            }
            return;
          case "typing":
            setTypingPreview({
              name: message.name,
              text: message.text,
              round: message.round,
            });
            return;
          case "answer_result": {
            const accepted = message.accepted ?? message.points > 0;
            const earned = message.points > 0;
            setFeedback({
              text: earned ? `${message.message} +${message.points} pts` : message.message,
              kind: earned ? "success" : accepted ? "info" : "error",
            });
            if (!accepted) {
              const held = holdRef.current;
              if (held?.kind === "submit") {
                setWordEndsAt(Date.now() + held.remaining * 1000);
                holdRef.current = null;
                setHold(null);
                // The same word resumes, so there is no waiting time to give back.
                releaseTeamClockHold();
              }
            }
            // Re-sync even after an error so clients cannot drift from the server.
            void refreshState();
            return;
          }
          case "error":
            setFeedback({ text: message.message, kind: "error" });
            setBusy(false);
            if (holdRef.current?.kind === "submit") {
              holdRef.current = null;
              setHold(null);
              releaseTeamClockHold();
              clockKeyRef.current = "";
              void refreshState();
            }
            if (holdRef.current?.kind === "timeout") {
              const current = stateRef.current;
              holdRef.current = null;
              setHold(null);
              releaseTeamClockHold();
              if (current?.word_ends_at) {
                const remaining = secondsFromDeadline(
                  current.word_ends_at,
                  current.word_remaining_seconds,
                  Date.now() - offsetRef.current,
                );
                clockKeyRef.current = `${current.round}:${current.current_turn}:${current.word}`;
                setWordEndsAt(Date.now() + remaining * 1000);
              }
            }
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
      const delay = reconnectDelay(attempt);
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
  }, [applyState, refreshState, releaseTeamClockHold, roomCode, token]);

  // A slow safety poll plus faster fallback polling while the socket is down.
  useEffect(() => {
    if (!token) return;
    const delay = connection === "connected" ? SLOW_POLL_MS : FAST_POLL_MS;
    const timer = window.setInterval(() => void refreshState(), delay);
    return () => window.clearInterval(timer);
  }, [connection, refreshState, token]);

  useEffect(() => {
    wordEndsAtRef.current = wordEndsAt;
  }, [wordEndsAt]);

  useEffect(() => {
    gameRemainingRef.current = secondsFromDeadline(
      state?.ends_at ?? null,
      state?.remaining_seconds ?? 0,
      Date.now() - serverOffset,
    );
  }, [now, serverOffset, state]);

  useEffect(() => {
    if (status !== "active") return;
    const timer = window.setInterval(() => setNow(Date.now()), 10);
    return () => window.clearInterval(timer);
  }, [status]);

  // The player whose turn it is starts a full clock when the word appears.
  // Everyone else follows the shared server deadline.
  useEffect(() => {
    if (!state || state.status !== "active" || !state.is_your_turn || hold || countingDown) return;
    const key = `${state.round}:${state.current_turn}:${state.word}`;
    if (clockKeyRef.current === key) return;
    clockKeyRef.current = key;

    const duration = state.word_ends_at
      ? secondsFromDeadline(
          state.word_ends_at,
          state.word_remaining_seconds,
          Date.now() - offsetRef.current,
        )
      : state.settings.word_seconds;
    setWordEndsAt(Date.now() + Math.max(0, duration) * 1000);

    if (state.word_ends_at) return;

    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      // Hold the team clock until the arm broadcast gives the waiting time back.
      startTeamClockHold();
      socket.send(JSON.stringify({ type: "arm", round: state.round }));
    }
  }, [countingDown, hold, startTeamClockHold, state]);

  useEffect(() => {
    if (
      !state?.is_your_turn ||
      wordEndsAt == null ||
      hold ||
      status !== "active" ||
      countingDown
    )
      return;
    const round = state.round;
    const delay = Math.max(0, wordEndsAt - Date.now());
    const timer = window.setTimeout(() => {
      const nextHold: Hold = { kind: "timeout" };
      holdRef.current = nextHold;
      setHold(nextHold);
      setWordEndsAt(null);
      startTeamClockHold();
      const socket = socketRef.current;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "timeout", round }));
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [
    countingDown,
    hold,
    startTeamClockHold,
    state?.is_your_turn,
    state?.round,
    status,
    wordEndsAt,
  ]);

  const turnOpen =
    status === "active" && !!state?.is_your_turn && !countingDown;

  // Never leave the field focused while it is read-only: mobile browsers then
  // refuse to open the keyboard when the turn starts.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    if (!turnOpen) {
      input.blur();
      return;
    }
    input.focus({ preventScroll: true });
  }, [turnOpen, state?.round, state?.word]);

  // A submission whose reply never arrives must not lock the answer field.
  useEffect(() => {
    if (hold?.kind !== "submit") return;
    const timer = window.setTimeout(() => {
      holdRef.current = null;
      setHold(null);
      releaseTeamClockHold();
      clockKeyRef.current = "";
      setFeedback({ text: "No answer from the server. Try again.", kind: "error" });
      void refreshState();
    }, SUBMIT_REPLY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [hold, refreshState, releaseTeamClockHold]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      if (teamHoldTimerRef.current !== undefined) window.clearTimeout(teamHoldTimerRef.current);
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
      const previous = loadRoomCredentials(code.trim().toUpperCase());
      const result = await joinMultiRoom(code, name, previous?.token);
      saveRoomCredentials(result.code, { token: result.token, name });
      applyState(result.state);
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
      applyState(await startMultiRoom(roomCode, token));
    } catch (cause) {
      setFeedback({ text: messageFrom(cause, "Could not start the game."), kind: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function leaveRoom() {
    if (token && roomCode && state?.status === "waiting") {
      try {
        await leaveMultiRoom(roomCode, token);
        clearRoomCredentials(roomCode);
      } catch {
        // Keep credentials so a later join can replace the old player row.
      }
    }
    router.push("/game");
  }

  function restart() {
    const socket = socketRef.current;
    if (!me?.is_host || busy) return;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setFeedback({ text: "Reconnecting to the room…", kind: "error" });
      return;
    }

    setFeedback(NO_FEEDBACK);
    setBusy(true);
    socket.send(JSON.stringify({ type: "restart" }));
  }

  function updateInput(value: string) {
    setInput(value);
    if (!state?.is_your_turn || hold !== null || countingDown) return;
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: "typing", text: value, round: state.round }));
  }

  function submitWord() {
    const word = input.trim();
    const socket = socketRef.current;
    if (!state?.is_your_turn) {
      setFeedback({
        text: state?.current_turn
          ? `Wait for ${state.current_turn}'s turn.`
          : "Wait for your turn.",
        kind: "info",
      });
      return;
    }
    if (
      !word ||
      status !== "active" ||
      holdRef.current ||
      countingDown ||
      !socket ||
      socket.readyState !== WebSocket.OPEN
    ) {
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        setFeedback({ text: "Reconnecting to the room…", kind: "error" });
      }
      return;
    }
    const remaining =
      wordEndsAtRef.current == null
        ? state.settings.word_seconds
        : Math.max(0, (wordEndsAtRef.current - Date.now()) / 1000);
    const nextHold: Hold = { kind: "submit", word, remaining };
    holdRef.current = nextHold;
    setHold(nextHold);
    setWordEndsAt(null);
    startTeamClockHold();
    setFeedback({ text: word, kind: "success" });
    socket.send(
      JSON.stringify({ type: "submit", word, round: state.round, remaining_seconds: remaining }),
    );
    socket.send(JSON.stringify({ type: "typing", text: "", round: state.round }));
    setInput("");
    inputRef.current?.focus({ preventScroll: true });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submitWord();
  }

  if (credentials === undefined) {
    return (
      <LoadingScreen label="Loading the room…" detail="Checking your saved spot in the lobby" />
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
        <LoadingScreen label="Connecting to the room…" detail="Syncing the latest game state" />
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

  const wordRemaining =
    hold?.kind === "timeout"
      ? 0
      : hold?.kind === "submit"
        ? hold.remaining
        : state.is_your_turn && wordEndsAt != null
          ? Math.max(0, (wordEndsAt - now) / 1000)
          : state.word_ends_at
            ? secondsFromDeadline(
                state.word_ends_at,
                state.word_remaining_seconds,
                now - serverOffset,
              )
            : state.settings.word_seconds;
  const wordPercent = Math.min(
    100,
    Math.max(0, (wordRemaining / Math.max(1, state.settings.word_seconds)) * 100),
  );
  // While a word loads, hold the co-op team clock where it stopped.
  const teamRemaining =
    status === "active" && teamClockHold != null
      ? teamClockHold
      : secondsFromDeadline(
          state.ends_at,
          state.remaining_seconds,
          now - serverOffset,
        );
  const connectionLabel = CONNECTION_LABEL[connection];
  const roomHeader = (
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
  );
  const turnLabel = turnLabelFor(state);
  const topPoints = state.players.reduce((top, player) => Math.max(top, player.points), 0);

  return (
    <main className={`${styles.game} ${styles.multiGame}`}>
      <button
        className={`${styles.menuBackButton} ${styles.cornerBackButton}`}
        onClick={() => void leaveRoom()}
      >
        ← Menu
      </button>

      {status === "active" ? (
        <>
          <div className={styles.multiRoomLayout}>
            <aside className={styles.multiLeftColumn}>
              {roomHeader}
            </aside>

          <div className={styles.multiMainColumn}>
            {mode === "coop" && (
              <div className={styles.multiTimerWrap}>
                <p className={`${styles.gameTimer} ${styles.multiTimer}`}>
                  {teamRemaining.toFixed(1)}
                </p>
                <span className={styles.timerLabel}>Team time</span>
              </div>
            )}

            <section className={styles.gameMidContainer}>
              <p
                className={`${styles.turnBanner} ${
                  state.is_your_turn ? styles.turnBannerMine : ""
                }`}
                role="status"
                aria-live="polite"
              >
                {turnLabel}
              </p>

              <p className={styles.gameErrMsg} role="status" aria-live="polite">
                {feedback.text}
              </p>

              <div className={styles.gameStats} aria-live="polite">
                {mode === "coop" ? (
                  <>
                    <div className={styles.gameStat}>
                      <span>Team points</span>
                      <strong>{state.team_points}</strong>
                    </div>
                    <div className={styles.gameStat}>
                      <span>Your points</span>
                      <strong>{me?.points ?? 0}</strong>
                    </div>
                  </>
                ) : (
                  <>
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
                        {hearts(me?.lives ?? 0, maxLives)}
                      </strong>
                    </div>
                  </>
                )}
              </div>

              <div className={styles.wordStage}>
                {hold?.kind === "submit" && (
                  <p className={styles.submittedChip} role="status" aria-live="polite">
                    Verifying “{hold.word}”…
                  </p>
                )}

                {hold?.kind === "timeout" ? (
                  <div className={styles.wordPending} role="status" aria-live="polite">
                    <span className={styles.loadingSpinner} aria-hidden="true" />
                    <span>Next word…</span>
                  </div>
                ) : (
                  <WordDisplay
                    word={state.word}
                    lastSyllable={state.last_syllable}
                    highlight={state.settings.highlight_last}
                  />
                )}
              </div>

              <p className={styles.typingLine} role="status" aria-live="polite">
                {!state.is_your_turn &&
                state.current_turn &&
                typingPreview?.name === state.current_turn &&
                typingPreview.round === state.round &&
                typingPreview.text
                  ? `${state.current_turn} typed: “${typingPreview.text}”`
                  : ""}
              </p>

              <div
                className={styles.gameBarTrack}
                role="progressbar"
                aria-label="Time left for this word"
                aria-valuemin={0}
                aria-valuemax={state.settings.word_seconds}
                aria-valuenow={Number(wordRemaining.toFixed(3))}
              >
                <div className={styles.gameBar} style={{ width: `${wordPercent}%` }} />
              </div>

              <form className={styles.answerForm} onSubmit={submit}>
                <label className={styles.visuallyHidden} htmlFor="multi-answer">
                  Enter a word starting with the highlighted syllable
                </label>
                <input
                  ref={inputRef}
                  id="multi-answer"
                  className={styles.gameNewWordContainer}
                  type="text"
                  inputMode="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="send"
                  placeholder={
                    countingDown
                      ? "Get ready..."
                      : state.is_your_turn
                        ? "Type a word and press Enter..."
                        : `Waiting for ${state.current_turn ?? "the next player"}...`
                  }
                  value={input}
                  readOnly={!turnOpen || hold !== null}
                  onChange={(event) => updateInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    event.preventDefault();
                    submitWord();
                  }}
                />
                <button type="submit" className={styles.visuallyHidden}>
                  Submit word
                </button>
              </form>
              <p className={styles.roundLabel}>
                {state.is_your_turn ? "Press Enter to submit" : "Your input unlocks on your turn"} ·
                Round {state.round}
              </p>
            </section>
            {state.settings.reuse_words === false && (
              <div className={styles.usedWordsBar}>
                <UsedWords words={state.used_words ?? []} variant="bar" />
              </div>
            )}
          </div>

          <aside className={styles.multiPanel}>
            <h2 className={styles.sectionTitle}>
              {mode === "coop" ? "Team score" : "Leaderboard"}
            </h2>
            {mode === "coop" && (
              <p className={styles.teamTotal}>Team total: {state.team_points} pts</p>
            )}
            <ol className={styles.leaderboard}>
              {state.players.map((player) => (
                <li
                  key={player.name}
                  className={`${styles.leaderRow} ${player.is_you ? styles.leaderYou : ""} ${
                    player.is_your_turn ? styles.leaderTurn : ""
                  }`}
                >
                  <span className={styles.leaderRank}>
                    {player.name}
                    {player.points === topPoints && topPoints > 0 && (
                      <span className={styles.firstBadge}>1st</span>
                    )}
                  </span>
                  <span className={styles.leaderScore}>
                    {player.points} pts · {formatScore(player.score_per_minute)}/min
                    {mode === "vs" && (
                      <>
                        {" "}
                        ·{" "}
                        <span className={styles.lives} aria-label={`${player.lives} lives`}>
                          {hearts(player.lives, maxLives)}
                        </span>
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ol>
          </aside>
          </div>
          {countingDown && (
            <div className={styles.gameCountdown} aria-live="assertive">
              {Math.ceil(countdownLeft)}
            </div>
          )}
        </>
      ) : status === "waiting" ? (
        <>
          <div className={styles.multiWaitingLayout}>
            <aside className={styles.multiRulesPanel}>
              <GameRules />
            </aside>
            {roomHeader}
            <section className={styles.multiPanel}>
              <h2>Waiting in the lobby</h2>
              <p>Share the room code with friends. The host starts when everyone is ready.</p>
              <p className={styles.modeNote}>
                {mode === "coop"
                  ? "Co-op: shared timer, team score, no lives."
                  : `VS: turn-based, ${maxLives} lives each, no overall timer.`}
              </p>
              <h3 className={styles.sectionTitle}>Players</h3>
              <ul className={styles.playerList}>
                {state.players.map((player) => (
                  <PlayerRow
                    key={player.name}
                    player={player}
                    maxLives={maxLives}
                    showLives={mode === "vs"}
                  />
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
          </div>
        </>
      ) : (
        <>
          {roomHeader}
          <section className={styles.multiPanel}>
            <h2>Game over</h2>
            <p className={styles.winnerText}>
              {mode === "coop"
                ? `Team finished with ${state.team_points} points`
                : `Winner: ${state.winner ?? "No one"}`}
            </p>
            <p className={styles.gameScore}>
              Your score/min: {formatScore(me?.final_score_per_minute ?? me?.score_per_minute ?? 0)}
            </p>
            <p className={styles.resultsDetail}>Your total score: {me?.points ?? 0}</p>
            {mode === "coop" && (
              <p className={styles.resultsDetail}>Team total: {state.team_points}</p>
            )}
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
                    {formatScore(player.final_score_per_minute ?? player.score_per_minute)} ·
                    Total score: {player.points}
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
