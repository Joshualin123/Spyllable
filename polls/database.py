
from pathlib import Path
import random
import sqlite3
import threading

# Absolute paths to your database files
BASE_DIR = Path(__file__).parent

start_db_path = BASE_DIR / "start.db"
check_db_path = BASE_DIR / "check.db"


# Connect once per process/worker
start_conn = sqlite3.connect(
    start_db_path,
    check_same_thread=False
)

check_conn = sqlite3.connect(
    check_db_path,
    check_same_thread=False
)


# Retrieve starting-word syllables
def get_start_syllables(word: str) -> list[str] | None:
    """Lookup in start.db (15.4k starting words)."""

    cur = start_conn.cursor()

    cur.execute(
        "SELECT syllables FROM lexicon WHERE word = ?",
        (word.strip().lower(),)
    )

    row = cur.fetchone()

    return row[0].split(";") if row else None

# The starting lexicon is small enough to keep in memory. Drawing from it avoids
# ORDER BY RANDOM(), which scanned the table on every single word.
_start_pool: list[tuple[str, str]] | None = None
_start_pool_lock = threading.Lock()


def load_start_pool() -> list[tuple[str, str]]:
    """Load (word, raw syllables) once per process."""
    global _start_pool
    if _start_pool is None:
        with _start_pool_lock:
            if _start_pool is None:
                cursor = start_conn.cursor()
                cursor.execute("SELECT word, syllables FROM lexicon")
                _start_pool = [(row[0], row[1]) for row in cursor.fetchall()]
    return _start_pool


def draw_words(count: int) -> list[tuple[str, list[str]]]:
    """Return `count` random starting words without hitting SQLite again."""
    pool = load_start_pool()
    if not pool:
        raise RuntimeError("Starting-word lexicon is empty")

    count = max(1, count)
    if count >= len(pool):
        picked = list(pool)
        random.shuffle(picked)
    else:
        picked = random.sample(pool, count)
    return [(word, syllables.split(";")) for word, syllables in picked]


def get_random_start_word() -> tuple[str, list[str]] | None:
    """Retrieve a random starting word and its syllables from the in-memory lexicon."""
    word, syllables = draw_words(1)[0]
    return word, syllables

# Retrieve validation-word syllables
def get_check_syllables(word: str) -> list[str] | None:
    """Lookup in check.db (131k full vocabulary)."""

    cur = check_conn.cursor()

    cur.execute(
        "SELECT syllables FROM lexicon WHERE word = ?",
        (word.strip().lower(),)
    )

    row = cur.fetchone()

    return row[0].split(";") if row else None
