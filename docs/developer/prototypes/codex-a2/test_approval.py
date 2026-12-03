"""Offline tests. The test issuer simulates an authenticated host, with no Codex UI."""

import hmac
import json
import secrets
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, replace
from pathlib import Path

from approval import SCHEMA, Decision, card_digest, settle


class ApprovalTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "approval.db"
        self.key = secrets.token_bytes(32)
        self.prompt = Decision(
            "prompt-1", "demo-1", "user:owner",
            card_digest("架空の議事録を確定", "例示用の議事録のみ", "demo-agent"),
            "session-1", "thread-1", 120, "accept",
        )
        with sqlite3.connect(self.path) as db:
            db.execute(SCHEMA)
            db.execute(
                "INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, 'A2', NULL, NULL)",
                (self.prompt.request_id, self.prompt.approval_id, self.prompt.actor,
                 self.prompt.card_digest, self.prompt.session_id, self.prompt.thread_id,
                 self.prompt.expires_at),
            )

    def sign(self, decision):
        payload = json.dumps(asdict(decision), sort_keys=True).encode()
        return hmac.digest(self.key, b"test-only:A2:" + payload, "sha256")

    def verify(self, decision, proof):
        return hmac.compare_digest(self.sign(decision), proof)

    def submit(self, decision, proof=None, timestamp=100):
        with sqlite3.connect(self.path) as db:
            return settle(db, decision, self.sign(decision) if proof is None else proof,
                          self.verify, lambda: timestamp)

    def test_matching_approval_returns_original_thread_and_consumes_request(self):
        self.assertEqual(self.submit(self.prompt), {
            "thread_id": "thread-1", "request_id": "demo-1",
            "level": "A2", "decision": "accept",
        })
        self.assertIsNone(self.submit(self.prompt))

    def test_even_signed_mismatches_are_rejected(self):
        for field in ("actor", "request_id", "approval_id", "card_digest",
                      "session_id", "thread_id", "expires_at"):
            with self.subTest(field=field):
                value = 121 if field == "expires_at" else "different"
                self.assertIsNone(self.submit(replace(self.prompt, **{field: value})))
        self.assertIsNotNone(self.submit(self.prompt))

    def test_choice_is_bound_to_proof_and_decline_can_settle(self):
        decline = replace(self.prompt, choice="decline")
        self.assertIsNone(self.submit(decline, self.sign(self.prompt)))
        self.assertEqual(self.submit(decline)["decision"], "decline")
        self.assertIsNone(self.submit(self.prompt))

    def test_cancel_leaves_request_pending_and_invalidates_prompt(self):
        self.assertIsNone(self.submit(replace(self.prompt, choice="cancel")))
        self.assertIsNone(self.submit(self.prompt))
        with sqlite3.connect(self.path) as db:
            self.assertEqual(db.execute("SELECT decision FROM requests").fetchone(), (None,))

    def test_untrusted_proof_or_expired_prompt_cannot_settle(self):
        self.assertIsNone(self.submit(self.prompt, proof=b"untrusted"))
        self.assertIsNone(self.submit(self.prompt, timestamp=120))

    def test_a3_cannot_settle(self):
        with sqlite3.connect(self.path) as db:
            db.execute("UPDATE requests SET required_level = 'A3'")
        self.assertIsNone(self.submit(self.prompt))

    def test_concurrent_delivery_settles_once(self):
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(self.submit, (self.prompt, self.prompt)))
        self.assertEqual(sum(result is not None for result in results), 1)


if __name__ == "__main__":
    unittest.main()
