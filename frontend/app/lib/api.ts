/**
 * Shared backend URLs, response types and fetch helpers for the Syllabl game.
 * All backend access should go through this module so the contract lives in one place.
 */

//syllable.onrender.com is given url from render
const configuredBackend = process.env.NEXT_PUBLIC_API_URL ?? "https://syllabl.onrender.com";
export const BACKEND_URL = configuredBackend.endsWith("/")
  ? configuredBackend
  : `${configuredBackend}/`;

/** Lightweight readiness probe used by BackendGate before the app is shown. */
export const HEALTH_URL = new URL("health/", BACKEND_URL).toString();

function webSocketBase(backendUrl: string): string {
  const url = new URL(backendUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws/multi";
  url.search = "";
  return url.toString().replace(/\/$/, "");
}

export const WS_BASE_URL = webSocketBase(BACKEND_URL);

export type GameStatus = "waiting" | "active" | "finished";

export interface SingleSettings {
  word_seconds: number;
  game_seconds: number;
  highlight_last: boolean;
  show_reset: boolean;
  /** False means an answer cannot be submitted twice; those games score 1.3×. */
  reuse_words?: boolean;
}

export type MultiMode = "coop" | "vs";

export interface MultiSettings {
  word_seconds: number;
  game_seconds: number;
  highlight_last: boolean;
  reuse_words?: boolean;
  mode: MultiMode;
  lives: number;
}

export interface SingleState {
  id: string;
  mode: "single";
  status: GameStatus;
  settings: SingleSettings;
  word: string;
  syllables: string[];
  last_syllable: string;
  round: number;
  /** Answers already accepted, oldest first. Only filled for no-reuse games. */
  used_words?: string[];
  points: number;
  score_per_minute: number;
  final_score_per_minute: number | null;
  remaining_seconds: number;
  word_remaining_seconds: number;
  /** False while the next word is on screen but its clock has not started. */
  word_timer_running?: boolean;
  ends_at: string | null;
  word_ends_at: string | null;
  /** Server clock at the moment this payload was built. */
  server_now?: string;
}

export interface MultiPlayer {
  id?: number;
  name: string;
  lives: number;
  points: number;
  score_per_minute: number;
  final_score_per_minute: number | null;
  is_host: boolean;
  is_you: boolean;
  is_your_turn: boolean;
  connected: boolean;
}

export interface MultiState {
  code: string;
  status: GameStatus;
  mode: MultiMode;
  started_at?: string | null;
  settings: MultiSettings;
  word: string;
  syllables: string[];
  last_syllable: string;
  round: number;
  /** Answers already accepted, oldest first. Only filled for no-reuse games. */
  used_words?: string[];
  turn_index: number;
  current_turn: string | null;
  current_turn_id?: number | null;
  is_your_turn: boolean;
  team_points: number;
  remaining_seconds: number;
  word_remaining_seconds: number;
  word_timer_running?: boolean;
  ends_at: string | null;
  word_ends_at: string | null;
  server_now?: string;
  players: MultiPlayer[];
  winner: string | null;
}

export type MultiServerMessage =
  | { type: "state"; state: MultiState }
  | { type: "answer_result"; message: string; points: number; accepted?: boolean }
  | { type: "typing"; name: string; text: string; round: number | null }
  | { type: "error"; message: string };

export interface RoomCredentials {
  token: string;
  name: string;
}

export type SingleAnswerResult =
  | { ok: true; message: string; points: number; state: SingleState }
  | {
      ok: false;
      message: string;
      points: number;
      resume_seconds: number;
      state: SingleState | null;
    };

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function endpoint(path: string): string {
  return new URL(path, BACKEND_URL).toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function errorMessage(body: unknown, fallback: string): string {
  if (isRecord(body)) {
    for (const key of ["message", "error", "detail"]) {
      const value = body[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  return fallback;
}

function jsonRequest(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

const OUTDATED_BACKEND_MESSAGE =
  "The deployed backend is out of date. Deploy the latest backend, then try again.";

/** New routes return 404 only while the deployed backend is still the old revision. */
async function requireCurrentBackend<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) {
      throw new ApiError(OUTDATED_BACKEND_MESSAGE, cause.status);
    }
    throw cause;
  }
}

async function request(
  path: string,
  init?: RequestInit,
): Promise<{ response: Response; body: unknown }> {
  let response: Response;
  try {
    response = await fetch(endpoint(path), init);
  } catch {
    throw new ApiError("Unable to reach the game server. Please try again.", 0);
  }
  return { response, body: await readBody(response) };
}

/** Fetch a JSON endpoint, throwing ApiError on a non-2xx response. */
export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const { response, body } = await request(path, init);
  if (!response.ok) {
    throw new ApiError(errorMessage(body, `Request failed (${response.status}).`), response.status);
  }
  return body as T;
}

// ---------------------------------------------------------------------------
// Single player
// ---------------------------------------------------------------------------

export function createSingleGame(settings: SingleSettings): Promise<{ id: string }> {
  return requireCurrentBackend(() =>
    apiFetch<{ id: string }>("polls/single/", jsonRequest("POST", settings)),
  );
}

export function getSingleState(id: string): Promise<SingleState> {
  return apiFetch<SingleState>(`polls/single/${encodeURIComponent(id)}/`);
}

export function startSingleGame(id: string): Promise<SingleState> {
  return apiFetch<SingleState>(`polls/single/${encodeURIComponent(id)}/start/`, {
    method: "POST",
  });
}

/**
 * A rejected answer is a normal game event (400 with an error/hint message),
 * so it is returned as a failed result rather than thrown.
 */
export async function submitSingleAnswer(
  id: string,
  word: string,
  remainingSeconds?: number,
): Promise<SingleAnswerResult> {
  const { response, body } = await request(
    `polls/single/${encodeURIComponent(id)}/answer/`,
    jsonRequest("POST", {
      word,
      remaining_seconds: remainingSeconds,
    }),
  );

  if (!response.ok) {
    const resume =
      isRecord(body) && typeof body.resume_seconds === "number" ? body.resume_seconds : 0;
    const state =
      isRecord(body) && isRecord(body.state) ? (body.state as unknown as SingleState) : null;
    return {
      ok: false,
      message: errorMessage(body, "That word is not valid."),
      points: 0,
      resume_seconds: resume,
      state,
    };
  }

  if (!isRecord(body) || !isRecord(body.state)) {
    throw new ApiError("The game server returned an invalid response.", response.status);
  }

  return {
    ok: true,
    message: typeof body.message === "string" ? body.message : "Valid",
    points: typeof body.points === "number" ? body.points : 0,
    state: body.state as unknown as SingleState,
  };
}

export function skipSingleWord(id: string, round: number): Promise<SingleState> {
  return apiFetch<SingleState>(
    `polls/single/${encodeURIComponent(id)}/skip/`,
    jsonRequest("POST", { round }),
  );
}

/** Start the word clock at the moment the word is actually on screen. */
export function armSingleWord(id: string, round: number, seconds?: number): Promise<SingleState> {
  return apiFetch<SingleState>(
    `polls/single/${encodeURIComponent(id)}/arm/`,
    jsonRequest("POST", { round, seconds }),
  );
}

/** Ask for the next word because the on-screen clock reached zero. */
export function timeoutSingleWord(id: string, round: number): Promise<SingleState> {
  return apiFetch<SingleState>(
    `polls/single/${encodeURIComponent(id)}/timeout/`,
    jsonRequest("POST", { round }),
  );
}

// ---------------------------------------------------------------------------
// Multiplayer
// ---------------------------------------------------------------------------

export interface MultiRoomResponse {
  code: string;
  token: string;
  state: MultiState;
}

export function createMultiRoom(
  input: { name: string } & MultiSettings,
): Promise<MultiRoomResponse> {
  return requireCurrentBackend(() =>
    apiFetch<MultiRoomResponse>("polls/multi/", jsonRequest("POST", input)),
  );
}

export function joinMultiRoom(
  code: string,
  name: string,
  token?: string,
): Promise<MultiRoomResponse> {
  return requireCurrentBackend(() =>
    apiFetch<MultiRoomResponse>("polls/multi/join/", jsonRequest("POST", { code, name, token })),
  );
}

export function leaveMultiRoom(code: string, token: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `polls/multi/${encodeURIComponent(code)}/leave/`,
    jsonRequest("POST", { token }),
  );
}

export function getMultiState(code: string, token: string): Promise<MultiState> {
  return apiFetch<MultiState>(
    `polls/multi/${encodeURIComponent(code)}/?token=${encodeURIComponent(token)}`,
  );
}

export function startMultiRoom(code: string, token: string): Promise<MultiState> {
  return apiFetch<MultiState>(
    `polls/multi/${encodeURIComponent(code)}/start/`,
    jsonRequest("POST", { token }),
  );
}

export function multiWebSocketUrl(code: string, token: string): string {
  return `${WS_BASE_URL}/${encodeURIComponent(code)}/?token=${encodeURIComponent(token)}`;
}

export function parseMultiMessage(raw: unknown): MultiServerMessage | null {
  if (!isRecord(raw) || typeof raw.type !== "string") return null;

  switch (raw.type) {
    case "state":
      return isRecord(raw.state)
        ? { type: "state", state: raw.state as unknown as MultiState }
        : null;
    case "answer_result": {
      const points = typeof raw.points === "number" ? raw.points : 0;
      return {
        type: "answer_result",
        message: typeof raw.message === "string" ? raw.message : "",
        points,
        accepted: typeof raw.accepted === "boolean" ? raw.accepted : points > 0,
      };
    }
    case "typing":
      return {
        type: "typing",
        name: typeof raw.name === "string" ? raw.name : "",
        text: typeof raw.text === "string" ? raw.text : "",
        round: typeof raw.round === "number" ? raw.round : null,
      };
    case "error":
      return {
        type: "error",
        message: typeof raw.message === "string" ? raw.message : "Something went wrong.",
      };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Credentials and display helpers
// ---------------------------------------------------------------------------

export function roomStorageKey(code: string): string {
  return `syllabl:room:${code}`;
}

export function saveRoomCredentials(code: string, credentials: RoomCredentials): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(roomStorageKey(code), JSON.stringify(credentials));
  } catch {
    // Storage can be unavailable (private mode); the room still works until refresh.
  }
}

export function loadRoomCredentials(code: string): RoomCredentials | null {
  if (typeof window === "undefined" || !code) return null;
  try {
    const raw = window.sessionStorage.getItem(roomStorageKey(code));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      typeof parsed.token === "string" &&
      parsed.token &&
      typeof parsed.name === "string" &&
      parsed.name
    ) {
      return { token: parsed.token, name: parsed.name };
    }
  } catch {
    // Ignore corrupt or unavailable storage and show the join form.
  }
  return null;
}

export function clearRoomCredentials(code: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(roomStorageKey(code));
  } catch {
    // Nothing to do if storage is unavailable.
  }
}

/** How far the local clock is ahead of the server clock, including one-way delay. */
export function serverClockOffset(
  serverNow: string | null | undefined,
  receivedAt = Date.now(),
): number {
  if (!serverNow) return 0;
  const parsed = Date.parse(serverNow);
  if (!Number.isFinite(parsed)) return 0;
  return receivedAt - parsed;
}

/** Convert a server deadline into a local countdown in seconds. */
export function secondsFromDeadline(
  deadline: string | null,
  fallback: number,
  referenceTime: number = Date.now(),
): number {
  if (!deadline) return Math.max(0, fallback);
  const target = Date.parse(deadline);
  if (!Number.isFinite(target)) return Math.max(0, fallback);
  return Math.max(0, (target - referenceTime) / 1000);
}

export function formatScore(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "0.0";
  return value.toFixed(1);
}
