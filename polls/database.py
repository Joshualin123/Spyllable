
from pathlib import Path
import sqlite3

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

def get_random_start_word() -> tuple[str, list[str]] | None:
    """Retrieve a random starting word and its syllables from start-dict.db."""

    cur = start_conn.cursor()

    cur.execute("""
        SELECT word, syllables
        FROM lexicon
        ORDER BY RANDOM()
        LIMIT 1
    """)

    row = cur.fetchone()

    if row:
        return row[0], row[1].split(";")

    return None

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
