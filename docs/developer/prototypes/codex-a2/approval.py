"""Standalone A2 verifier prototype. The injected verifier defines the trust boundary."""

import hashlib
import json
import sqlite3
from dataclasses import dataclass
from typing import Callable


@dataclass(frozen=True)
class Decision:
    approval_id: str
    request_id: str
    actor: str
    card_digest: str
    session_id: str
    thread_id: str
    expires_at: int
    choice: str


def card_digest(title: str, summary: str, requester: str) -> str:
    card = json.dumps([title, summary, requester], ensure_ascii=False).encode()
    return hashlib.sha256(card).hexdigest()


SCHEMA = """
CREATE TABLE requests (
    request_id TEXT PRIMARY KEY,
    approval_id TEXT NOT NULL UNIQUE,
    actor TEXT NOT NULL,
    card_digest TEXT NOT NULL,
    session_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    required_level TEXT NOT NULL,
    decision TEXT,
    decided_at INTEGER
)
"""


def settle(
    db: sqlite3.Connection,
    decision: Decision,
    proof: bytes,
    verify: Callable[[Decision, bytes], bool],
    now: Callable[[], int],
) -> dict[str, str] | None:
    if decision.choice not in ("accept", "decline", "cancel") or not verify(decision, proof):
        return None

    db.execute("BEGIN IMMEDIATE")
    try:
        timestamp = now()
        fields = (
            decision.request_id, decision.approval_id, decision.actor,
            decision.card_digest, decision.session_id, decision.thread_id,
            decision.expires_at, timestamp,
        )
        match = """
            request_id = ? AND approval_id = ? AND actor = ? AND card_digest = ?
            AND session_id = ? AND thread_id = ? AND expires_at = ? AND expires_at > ?
            AND required_level = 'A2' AND decision IS NULL
        """
        if decision.choice == "cancel":
            # Invalidate this prompt without settling the request.
            cursor = db.execute(
                "UPDATE requests SET expires_at = 0 WHERE " + match, fields
            )
        else:
            cursor = db.execute(
                "UPDATE requests SET decision = ?, decided_at = ? WHERE " + match,
                (decision.choice, timestamp, *fields),
            )
        db.commit()
    except BaseException:
        db.rollback()
        raise

    if cursor.rowcount == 0 or decision.choice == "cancel":
        return None
    return {
        "thread_id": decision.thread_id,
        "request_id": decision.request_id,
        "level": "A2",
        "decision": decision.choice,
    }
