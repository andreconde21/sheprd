"""Unit tests for herdr-app/bin/cards that need no herdr-core.

Run: python3 -m unittest herdr-app/tests/test_cards.py
"""

import argparse
import contextlib
import datetime as dt
import copy
import datetime as dt
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader("cards", os.path.join(HERE, "..", "bin", "cards"))
cards = importlib.util.module_from_spec(importlib.util.spec_from_loader("cards", loader))
loader.exec_module(cards)

TASK = "---\nid: SHE-1\nstatus: in-progress\n---\n\n## Description\n\nx\n\n## Decisions\n\n- old one\n\n## Validation\n\ny\n"


class WritebackTests(unittest.TestCase):
    def test_status_replaced_only_in_front_matter(self):
        text = cards.set_status(TASK + "\nstatus: body text\n", "verify")
        self.assertIn("status: verify\n---", text)
        self.assertIn("status: body text", text)

    def test_status_added_when_missing(self):
        self.assertIn("status: done", cards.set_status("---\nid: X-1\n---\nbody\n", "done"))

    def test_decisions_appended_once_under_their_section(self):
        once = cards.add_decisions(TASK, ["old one", "new choice"])
        self.assertEqual(once, cards.add_decisions(once, ["old one", "new choice"]))
        decisions = once.split("## Decisions")[1].split("## Validation")[0]
        self.assertEqual(decisions.count("- old one"), 1)
        self.assertIn("- new choice", decisions)

    def test_decisions_section_created_when_missing(self):
        self.assertTrue(cards.add_decisions("# Title\n", ["a"]).endswith("## Decisions\n\n- a\n"))

    def test_writeback_end_to_end_keeps_mode(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, "sheprd"))
            path = os.path.join(root, "sheprd", "SHE-1.md")
            with open(path, "w") as f:
                f.write(TASK)
            os.chmod(path, 0o644)
            cards.writeback_config = lambda: {
                "markdown_path": "{root}/{project}/{id}.md", "root": root,
                "projects": {"SHE": "sheprd"}, "done_status": "verify",
            }
            card = {"id": "SHE-1", "decisions": [{"text": "x"}], "summary": "Merged", "done_at": "2026-11-01T00:00:00+00:00"}
            self.assertEqual(cards.writeback(card), {"ok": True, "message": "wrote SHE-1.md"})
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o644)
            with open(path) as f:
                self.assertIn("- Done 2026-11-01: Merged", f.read())
            self.assertFalse(cards.writeback({**card, "id": "ZZ-1"})["ok"])


class AnswerTests(unittest.TestCase):
    def test_plain_answers_stay_bare_and_others_are_quoted(self):
        self.assertEqual(cards.answer_text("Stripe"), "Stripe")
        self.assertEqual(cards.answer_text('EUR "only"'), '"EUR \\"only\\""')


class ImportTests(unittest.TestCase):
    def test_sidebar_toml_import_drops_sheprd_marks(self):
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, ".config", "herdr"))
            with open(os.path.join(home, ".config", "herdr", "sidebar.toml"), "w") as f:
                f.write('hidden = ["dev/x"]\nunread = ["dev/w1:p1"]\n[[group]]\nname = "A"\nmatch = ["a"]\n')
            old = os.environ["HOME"]
            os.environ["HOME"] = home
            try:
                view = cards.sidebar_import()
            finally:
                os.environ["HOME"] = old
        self.assertEqual(view["projects"], [{"name": "A", "match": ["a"]}])
        self.assertEqual(view["hidden"], ["dev/x"])
        self.assertEqual(view["marks"]["unread"], [])


class FakeCore:
    """herdr-core's doc.get/doc.set in memory: versions, conflicts, the 1 MiB cap."""

    docs = {}
    cap = 1024 * 1024

    def call(self, method, params):
        name = params["name"]
        value, version = self.docs.get(name, (None, 0))
        if method == "doc.get":
            return {"value": copy.deepcopy(value), "version": version}
        if params["version"] != version:
            raise cards.RpcError({"message": "conflict", "data": {"kind": "conflict"}})
        if len(json.dumps(params["value"])) > self.cap:
            raise cards.RpcError({"message": "document exceeds 1 MiB of JSON", "data": {"kind": "invalid_params"}})
        self.docs[name] = (copy.deepcopy(params["value"]), version + 1)
        return {"version": version + 1}

    def close(self):
        pass


def ns(**kw):
    base = {"terminal": "t7", "title": None, "status": None, "summary": None, "link": None}
    return argparse.Namespace(**{**base, **kw})


def quiet(fn, *args):
    with contextlib.redirect_stdout(io.StringIO()):
        fn(*args)


class LedgerTests(unittest.TestCase):
    def setUp(self):
        FakeCore.docs = {}
        FakeCore.cap = 1024 * 1024
        self.saved = (cards.Core, cards.born_of, subprocess.run)
        cards.Core = FakeCore
        self.born = {"t7": 1}
        cards.born_of = lambda t: self.born.get(t)
        self.sent = []
        self.during_send = None

        def run(argv, **kw):
            self.sent.append(argv[-1])
            if self.during_send:
                hook, self.during_send = self.during_send, None
                hook()
            return subprocess.CompletedProcess(argv, 0, "", "")

        subprocess.run = run
        self.archive_dir = tempfile.mkdtemp()
        self.saved_archive = cards.ARCHIVE_DIR
        cards.ARCHIVE_DIR = os.path.join(self.archive_dir, "archive")

    def tearDown(self):
        cards.Core, cards.born_of, subprocess.run = self.saved
        cards.ARCHIVE_DIR = self.saved_archive
        shutil.rmtree(self.archive_dir, ignore_errors=True)

    def doc(self):
        return cards.read_doc()

    def ask(self, card_id, question):
        quiet(cards.cmd_ask, ns(id=card_id, question=question, option=None, recommend=None))

    def stage(self, n, answer, card_id="SHE-1"):
        quiet(cards.cmd_stage, argparse.Namespace(terminal="t7", id=card_id, n=n, answer=answer))

    def test_send_marks_sent_only_what_it_typed(self):
        self.ask("SHE-1", "Provider?")
        self.ask("SHE-1", "Currency?")
        self.stage(1, "A")

        def meanwhile():  # a click while hc send waits for the person to pause
            self.stage(2, "late answer")
            with self.assertRaises(SystemExit):  # Q1 is being sent: it can't change under the send
                with contextlib.redirect_stderr(io.StringIO()):
                    self.stage(1, "changed mind")

        self.during_send = meanwhile
        quiet(cards.cmd_send, argparse.Namespace(terminal="t7"))
        self.assertEqual(self.sent, ["SHE-1 Q1 (Provider?) → A"])
        q1, q2 = self.doc()["cards"]["t7/SHE-1"]["questions"]
        self.assertEqual((q1["state"], q1["answer"]), ("sent", "A"))
        self.assertEqual((q2["state"], q2["answer"]), ("staged", "late answer"))
        quiet(cards.cmd_send, argparse.Namespace(terminal="t7"))
        self.assertEqual(self.sent[-1], "SHE-1 Q2 (Currency?) → late answer")

    def test_send_puts_dashes_after_double_dash(self):
        self.ask("SHE-1", "Provider?")
        self.stage(1, "-h")
        argv = []
        subprocess.run = lambda a, **kw: argv.extend(a) or subprocess.CompletedProcess(a, 0, "", "")
        quiet(cards.cmd_send, argparse.Namespace(terminal="t7"))
        self.assertEqual(argv[1:4], ["send", "--", "t7"])

    def test_a_claim_left_by_a_dead_send_expires(self):
        self.ask("SHE-1", "Provider?")
        self.stage(1, "A")
        value, version = FakeCore.docs[cards.DOC]
        q = value["cards"]["t7/SHE-1"]["questions"][0]
        q.update(state="sending", claim="dead", claimed_at=cards.now())
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            self.stage(1, "B")  # fresh claim: refused
        q["claimed_at"] = "2000-01-01T00:00:00+00:00"
        self.stage(1, "B")  # stale claim: may be staged again
        quiet(cards.cmd_send, argparse.Namespace(terminal="t7"))
        self.assertEqual(self.sent, ["SHE-1 Q1 (Provider?) → B"])
        sent = self.doc()["cards"]["t7/SHE-1"]["questions"][0]
        self.assertEqual(sent["state"], "sent")
        self.assertNotIn("claim", sent)

    def test_second_send_finds_nothing(self):
        self.ask("SHE-1", "Provider?")
        self.stage(1, "A")
        quiet(cards.cmd_send, argparse.Namespace(terminal="t7"))
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            cards.cmd_send(argparse.Namespace(terminal="t7"))
        self.assertEqual(len(self.sent), 1)

    def test_failed_send_puts_answers_back(self):
        self.ask("SHE-1", "Provider?")
        self.stage(1, "A")
        subprocess.run = lambda argv, **kw: subprocess.CompletedProcess(argv, 1, "", "blocked")
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            cards.cmd_send(argparse.Namespace(terminal="t7"))
        self.assertEqual(self.doc()["cards"]["t7/SHE-1"]["questions"][0]["state"], "staged")
        self.assertEqual(self.doc()["inbox"], {})

    def backdate(self, key, days):
        doc = self.doc()
        doc["cards"][key]["updated_at"] = (cards.dt.datetime.now(cards.dt.timezone.utc) - cards.dt.timedelta(days=days)).isoformat(timespec="seconds")
        FakeCore.docs[cards.DOC] = (doc, FakeCore.docs[cards.DOC][1])

    def test_a_new_program_in_the_terminal_keeps_open_cards(self):
        self.ask("SHE-1", "Provider?")
        self.born["t7"] = 2  # the terminal got a new program (core restart or new session)
        quiet(cards.cmd_update, ns(id="SHE-2", status="dev"))
        card = self.doc()["cards"]["t7/SHE-1"]
        self.assertEqual(len(card["questions"]), 1)
        self.assertEqual(card["born"], 2)  # adopted by the new program

    def test_a_new_program_drops_finished_cards(self):
        self.ask("SHE-1", "Provider?")
        quiet(cards.cmd_done, ns(id="SHE-1", summary="ok"))
        self.born["t7"] = 2
        quiet(cards.cmd_update, ns(id="SHE-2", status="dev"))
        self.assertNotIn("t7/SHE-1", self.doc()["cards"])

    def test_a_new_program_lets_stale_open_cards_expire(self):
        self.ask("SHE-1", "Provider?")
        self.backdate("t7/SHE-1", cards.KEEP_PREVIOUS_DAYS + 1)
        self.born["t7"] = 2
        quiet(cards.cmd_update, ns(id="SHE-2", status="dev"))
        self.assertNotIn("t7/SHE-1", self.doc()["cards"])

    def test_a_card_the_program_keeps_updating_never_expires_on_restart_alone(self):
        self.ask("SHE-1", "Provider?")
        self.backdate("t7/SHE-1", cards.KEEP_PREVIOUS_DAYS - 1)
        self.born["t7"] = 2
        quiet(cards.cmd_update, ns(id="SHE-2", status="dev"))
        self.assertIn("t7/SHE-1", self.doc()["cards"])

    def test_answers_for_the_previous_program_are_not_delivered_to_the_next(self):
        self.ask("SHE-1", "Provider?")
        self.stage(1, "A")
        quiet(cards.cmd_send, argparse.Namespace(terminal="t7"))
        self.assertTrue(self.doc()["inbox"]["t7"])  # unread, typed for the first program
        self.born["t7"] = 2  # a new program in t7: maybe another task
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cards.cmd_answers(argparse.Namespace(terminal="t7", peek=False))
        self.assertEqual(out.getvalue().strip(), "no new answers")
        self.assertEqual(self.doc()["inbox"].get("t7", []), [])
        # the answer is still on its question, on the adopted card
        question = self.doc()["cards"]["t7/SHE-1"]["questions"][0]
        self.assertEqual((question["state"], question["answer"]), ("sent", "A"))

    def test_an_inferred_update_never_overrides_an_explicit_one(self):
        quiet(cards.cmd_update, ns(id="SHE-1", title="Mine", status="dev"))
        quiet(cards.cmd_update, ns(id="SHE-1", title="Guess", status="running", summary="from a hook", inferred=True))
        card = self.doc()["cards"]["t7/SHE-1"]
        self.assertEqual((card["title"], card["status"], card["summary"]), ("Mine", "dev", "from a hook"))

    def test_an_inferred_update_does_not_reopen_a_done_card(self):
        quiet(cards.cmd_update, ns(id="SHE-1", title="Mine"))
        quiet(cards.cmd_done, ns(id="SHE-1", summary="ok"))
        quiet(cards.cmd_update, ns(id="SHE-1", status="running", inferred=True))
        card = self.doc()["cards"]["t7/SHE-1"]
        self.assertTrue(card["done"])
        self.assertEqual(card["status"], "done")

    def test_inferred_questions_are_replaced_and_can_be_cleared(self):
        quiet(cards.cmd_update, ns(id="session", inferred=True, inferred_question=["Monthly?"]))
        quiet(cards.cmd_update, ns(id="session", inferred=True, inferred_question=["Yearly?"]))
        texts = [q["text"] for q in self.doc()["cards"]["t7/session"]["questions"] if q["state"] == "open"]
        self.assertEqual(texts, ["Yearly?"])
        quiet(cards.cmd_update, ns(id="session", inferred=True, clear_questions=True))
        self.assertEqual([q for q in self.doc()["cards"]["t7/session"]["questions"] if q["state"] == "open"], [])

    def test_an_explicit_question_survives_inferred_replacement(self):
        self.ask("SHE-1", "Provider?")
        quiet(cards.cmd_update, ns(id="SHE-1", inferred=True, clear_questions=True))
        self.assertEqual(len(self.doc()["cards"]["t7/SHE-1"]["questions"]), 1)

    def test_the_agent_closes_a_question_the_user_answered_in_chat(self):
        self.ask("SHE-1", "Provider?")
        self.ask("SHE-1", "Currency?")
        quiet(cards.cmd_answered, ns(id="SHE-1", question=1, all=False, answer="Stripe"))
        q1, q2 = self.doc()["cards"]["t7/SHE-1"]["questions"]
        self.assertEqual((q1["state"], q1["answer"]), ("answered", "Stripe"))
        self.assertIn("answered_at", q1)
        self.assertEqual(q2["state"], "open")
        self.assertFalse(cards.live(q1))

    def test_answered_without_an_answer_text_keeps_none(self):
        self.ask("SHE-1", "Provider?")
        quiet(cards.cmd_answered, ns(id="SHE-1", question=1, all=False, answer=None))
        self.assertIsNone(self.doc()["cards"]["t7/SHE-1"]["questions"][0]["answer"])

    def test_answered_all_closes_every_open_question_but_not_sent_ones(self):
        self.ask("SHE-1", "Provider?")
        self.ask("SHE-1", "Currency?")
        self.stage(1, "A")
        quiet(cards.cmd_send, argparse.Namespace(terminal="t7"))  # Q1 is now sent
        quiet(cards.cmd_answered, ns(id="SHE-1", question=None, all=True, answer=None))
        states = [q["state"] for q in self.doc()["cards"]["t7/SHE-1"]["questions"]]
        self.assertEqual(states, ["sent", "answered"])

    def test_answered_needs_a_live_question_and_a_target(self):
        self.ask("SHE-1", "Provider?")
        quiet(cards.cmd_answered, ns(id="SHE-1", question=1, all=False, answer=None))
        for args in (ns(id="SHE-1", question=1, all=False, answer=None),  # already closed
                     ns(id="SHE-1", question=9, all=False, answer=None),
                     ns(id="SHE-1", question=None, all=False, answer=None),  # no target
                     ns(id="NOPE-1", question=1, all=False, answer=None)):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                cards.cmd_answered(args)

    def replied(self, *items):
        return quiet(cards.cmd_replied, ns(items=list(items)))

    def states(self):
        return [q["state"] for q in self.doc()["cards"]["t7/SHE-1"]["questions"]]

    def test_replied_marks_only_open_questions(self):
        for text in ("A?", "B?", "C?", "D?"):
            self.ask("SHE-1", text)
        self.stage(2, "x")
        quiet(cards.cmd_answered, ns(id="SHE-1", question=3, all=False, answer=None))
        quiet(cards.cmd_dismiss, ns(terminal="t7", id="SHE-1", question=4))
        self.replied("SHE-1:1", "SHE-1:2", "SHE-1:3", "SHE-1:4", "SHE-1:9", "NOPE-1:1", "bad", "SHE-1:x")
        self.assertEqual(self.states(), ["replied", "staged", "answered", "dismissed"])
        self.assertIn("replied_at", self.doc()["cards"]["t7/SHE-1"]["questions"][0])
        self.assertFalse(cards.live(self.doc()["cards"]["t7/SHE-1"]["questions"][0]))

    def test_a_replied_question_can_still_be_answered_or_reopened(self):
        self.ask("SHE-1", "A?")
        self.ask("SHE-1", "B?")
        self.replied("SHE-1:1", "SHE-1:2")
        quiet(cards.cmd_answered, ns(id="SHE-1", question=1, all=False, answer="Stripe"))
        quiet(cards.cmd_reopen, ns(terminal="t7", id="SHE-1", question=2))
        self.assertEqual(self.states(), ["answered", "open"])
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            cards.cmd_reopen(ns(terminal="t7", id="SHE-1", question=1))  # answered, not replied

    def test_a_replied_question_is_dismissed_like_any_other(self):
        self.ask("SHE-1", "A?")
        self.replied("SHE-1:1")
        quiet(cards.cmd_dismiss, ns(terminal="t7", id="SHE-1", question=1))
        self.assertEqual(self.states(), ["dismissed"])

    def test_a_new_inferred_question_set_leaves_replied_ones_alone(self):
        quiet(cards.cmd_update, ns(id="SHE-1", title=None, status=None, summary=None, link=None, inferred=True,
                                   inferred_question=["Old?"], clear_questions=False))
        self.replied("SHE-1:1")
        quiet(cards.cmd_update, ns(id="SHE-1", title=None, status=None, summary=None, link=None, inferred=True,
                                   inferred_question=["New?"], clear_questions=False))
        self.assertEqual(self.states(), ["replied", "open"])

    def test_a_question_being_sent_is_not_closed_under_the_send(self):
        self.ask("SHE-1", "Provider?")
        self.stage(1, "A")

        def meanwhile():
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                cards.cmd_answered(ns(id="SHE-1", question=1, all=False, answer=None))

        self.during_send = meanwhile
        quiet(cards.cmd_send, argparse.Namespace(terminal="t7"))
        self.assertEqual(self.doc()["cards"]["t7/SHE-1"]["questions"][0]["state"], "sent")

    def test_write_over_the_cap_prunes_history_and_lands(self):
        for i in range(30):
            self.ask(f"SHE-{i}", "q")
            quiet(cards.cmd_done, ns(id=f"SHE-{i}", summary="x" * 500))
        FakeCore.cap = len(json.dumps(self.doc())) - 100
        quiet(cards.cmd_update, ns(id="SHE-99", status="dev"))
        self.assertIn("t7/SHE-99", self.doc()["cards"])
        self.assertFalse(any(c["done"] for c in self.doc()["cards"].values()))
        (saved,) = os.listdir(cards.ARCHIVE_DIR)  # the pre-prune ledger is kept on disk
        with open(os.path.join(cards.ARCHIVE_DIR, saved)) as f:
            self.assertIn("t7/SHE-0", json.load(f)["cards"])

    def test_prune_bounds_answered_questions_and_read_answers(self):
        doc = cards.empty_doc()
        card = cards.get_card(doc, "t7", "SHE-1", create=True)
        card["questions"] = [{"n": i, "state": "sent"} for i in range(50)] + [{"n": 99, "state": "open"}]
        doc["inbox"]["t7"] = [{"line": str(i), "at": cards.now(), "read": True} for i in range(40)]
        cards.prune(doc)
        self.assertEqual(len(card["questions"]), 21)
        self.assertEqual(card["questions"][-1]["n"], 99)
        self.assertEqual(len(doc["inbox"]["t7"]), 5)

    def test_prune_drops_cards_closed_by_status_only(self):
        doc = cards.empty_doc()
        old = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=3)).isoformat()
        for n, status in enumerate(["done", "Cancelled", "review"]):
            card = cards.get_card(doc, "t7", f"SHE-{n}", create=True)
            card["status"], card["updated_at"] = status, cards.now()
        cards.prune(doc)
        self.assertEqual(len(doc["cards"]), 3)  # finished today: kept for FINISHED_STATUS_DAYS
        for card in doc["cards"].values():
            card["updated_at"] = old
        cards.prune(doc)
        self.assertEqual(sorted(doc["cards"]), ["t7/SHE-2"])

    def test_hard_prune_keeps_newest_copy_and_live_questions(self):
        doc = cards.empty_doc()
        for n, terminal in enumerate(["t1", "t2", "t3"]):
            card = cards.get_card(doc, terminal, "SHE-1", create=True)
            card["status"], card["updated_at"] = "review", f"2099-01-0{n + 1}T00:00:00+00:00"
        doc["cards"]["t1/SHE-1"]["questions"] = [{"n": 1, "state": "open"}]
        stale = cards.get_card(doc, "t4", "SHE-2", create=True)
        stale["status"], stale["updated_at"] = "review", "2020-01-01T00:00:00+00:00"
        asking = cards.get_card(doc, "t4", "SHE-3", create=True)
        asking["status"], asking["updated_at"] = "done", cards.now()
        asking["questions"] = [{"n": 1, "state": "open"}]
        cards.prune(doc, hard=True)
        self.assertEqual(sorted(doc["cards"]), ["t1/SHE-1", "t3/SHE-1", "t4/SHE-3"])

    def test_no_prune_rule_drops_a_question_replied_in_chat(self):
        doc = cards.empty_doc()
        old = "2020-01-01T00:00:00+00:00"
        for terminal, card_id, status, stamp in [("t1", "SHE-1", "review", old), ("t2", "SHE-1", "review", cards.now()),
                                                  ("t3", "SHE-2", "done", old), ("t4", "SHE-3", "review", old)]:
            card = cards.get_card(doc, terminal, card_id, create=True)
            card["status"], card["updated_at"] = status, stamp
            card["questions"] = [{"n": n, "state": "answered"} for n in range(30)] + [{"n": 99, "state": "replied"}]
        cards.prune(doc, hard=True)
        self.assertEqual(sorted(doc["cards"]), ["t1/SHE-1", "t2/SHE-1", "t3/SHE-2", "t4/SHE-3"])
        for card in doc["cards"].values():
            self.assertEqual(card["questions"][-1], {"n": 99, "state": "replied"})


import struct


def png(width=1, height=1):
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + struct.pack(">II", width, height) + b"\x08\x02\0\0\0" + b"\0" * 8


def gif(width=1, height=1, frames=None):
    """A gif with a screen of width x height and the given frames (default: one filling it)."""
    body = b"".join(b"\x2c" + struct.pack("<HHHH", 0, 0, w, h) + b"\0\x02\x01\0\0" for w, h in (frames or [(width, height)]))
    return b"GIF89a" + struct.pack("<HH", width, height) + b"\0\0\0" + body + b"\x3b"


def jpeg(width=1, height=1):
    return (b"\xff\xd8\xff\xe0\x00\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0"
            + b"\xff\xc0\x00\x11\x08" + struct.pack(">HH", height, width) + b"\x03" + b"\0" * 9)


def webp_x(width=1, height=1):
    return (b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0" + (width - 1).to_bytes(3, "little")
            + (height - 1).to_bytes(3, "little"))


def webp_l(width=1, height=1):
    return b"RIFF\0\0\0\0WEBPVP8L\0\0\0\0\x2f" + ((width - 1) | ((height - 1) << 14)).to_bytes(4, "little")


def webp_lossy(width=1, height=1):
    return (b"RIFF\0\0\0\0WEBPVP8 \0\0\0\0\0\0\0\x9d\x01\x2a" + struct.pack("<HH", width, height))


PNG = png()
WEBP = webp_x()


def evidence_args(**kw):
    base = dict(id="SHE-1", image=None, test=None, link=None, label=None, clear=False)
    return ns(**{**base, **kw})


class EvidenceTests(unittest.TestCase):
    setUp_ledger = LedgerTests.setUp
    tearDown_ledger = LedgerTests.tearDown
    doc = LedgerTests.doc

    def setUp(self):
        self.setUp_ledger()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = os.path.join(self.tmp.name, "store")
        self.env = unittest.mock.patch.dict(os.environ, {"SHEPRD_EVIDENCE_DIR": self.store})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.tearDown_ledger()

    def file(self, name, data):
        path = os.path.join(self.tmp.name, name)
        with open(path, "wb") as handle:
            handle.write(data)
        return path

    def add(self, **kw):
        quiet(cards.cmd_evidence, evidence_args(**kw))

    def items(self):
        return self.doc()["cards"]["t7/SHE-1"]["evidence"]

    def refuses(self, fn, args):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            fn(args)

    def test_images_are_copied_to_a_private_folder_and_read_back_as_base64(self):
        self.add(image=self.file("shot.png", PNG), label="Login page")
        item = self.items()[0]
        self.assertEqual((item["kind"], item["mime"], item["label"]), ("image", "image/png", "Login page"))
        stored = os.path.join(self.store, item["file"])
        with open(stored, "rb") as handle:
            self.assertEqual(handle.read(), PNG)
        self.assertEqual(os.stat(stored).st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(self.store).st_mode & 0o777, 0o700)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cards.cmd_evidence_image(ns(id="SHE-1", n=1))
        import base64
        self.assertEqual(base64.b64decode(out.getvalue()), PNG)

    def test_webp_is_accepted_and_other_types_are_not(self):
        self.add(image=self.file("a.webp", WEBP))
        self.assertEqual(self.items()[0]["mime"], "image/webp")
        for name, data in (("a.svg", b"<svg xmlns='x'/>"), ("a.png", b"not a png at all"), ("a.txt", b"")):
            self.refuses(cards.cmd_evidence, evidence_args(image=self.file(name, data)))

    def test_image_sizes_are_read_from_every_format_and_capped(self):
        for make in (png, gif, jpeg, webp_x, webp_l, webp_lossy):
            self.assertEqual(cards.image_size(make(640, 480)), (640, 480), make.__name__)
            self.assertEqual(cards.image_size(make(4000, 4000)), (4000, 4000), make.__name__)
            self.add(image=self.file(f"ok-{make.__name__}", make(4000, 4000)))  # exactly 16 Mpx
            self.add(image=self.file(f"wide-{make.__name__}", make(16000, 1000)))  # long, but within the budget
            for wide, tall in ((4001, 4000), (8000, 8000), (16383, 16383)):
                self.refuses(cards.cmd_evidence, evidence_args(image=self.file("big", make(wide, tall))))

    def test_a_gif_is_checked_frame_by_frame(self):
        self.add(image=self.file("ok.gif", gif(100, 100, [(100, 100)] * 50)))
        # a small screen whose frames claim a huge area
        self.refuses(cards.cmd_evidence, evidence_args(image=self.file("f1.gif", gif(10, 10, [(10, 10), (8000, 8000)]))))
        # every frame within the budget, together far beyond it
        self.refuses(cards.cmd_evidence, evidence_args(image=self.file("f2.gif", gif(4000, 4000, [(4000, 4000)] * 5))))
        self.refuses(cards.cmd_evidence, evidence_args(image=self.file("f3.gif", gif(10, 10, [(10, 10)] * 501))))
        self.refuses(cards.cmd_evidence, evidence_args(image=self.file("f4.gif", gif(10, 10, [(0, 5)]))))
        # a gif whose blocks cannot be followed
        self.refuses(cards.cmd_evidence, evidence_args(image=self.file("f5.gif", gif(10, 10)[:-3])))
        self.refuses(cards.cmd_evidence, evidence_args(image=self.file("f6.gif", b"GIF89a" + struct.pack("<HH", 1, 1) + b"\0\0\0\x99")))

    def test_an_image_whose_size_cannot_be_read_is_refused(self):
        for data in (b"\x89PNG\r\n\x1a\n" + b"\0" * 4, b"\xff\xd8\xff\xe0\x00\x02", b"RIFF\0\0\0\0WEBPVP8Z" + b"\0" * 20):
            self.refuses(cards.cmd_evidence, evidence_args(image=self.file("odd", data)))

    def test_a_stored_file_swapped_for_an_oversized_image_is_not_served(self):
        self.add(image=self.file("shot.png", PNG))
        with open(os.path.join(self.store, self.items()[0]["file"]), "wb") as handle:
            handle.write(png(5000, 5000))
        self.refuses(cards.cmd_evidence_image, ns(id="SHE-1", n=1))

    def test_a_loose_evidence_folder_is_tightened_and_a_foreign_one_refused(self):
        os.makedirs(self.store, mode=0o755)
        os.chmod(self.store, 0o755)
        self.add(image=self.file("shot.png", PNG))
        self.assertEqual(os.stat(self.store).st_mode & 0o777, 0o700)
        link = os.path.join(self.tmp.name, "linked")
        os.symlink(self.store, link)
        with unittest.mock.patch.dict(os.environ, {"SHEPRD_EVIDENCE_DIR": link}):
            self.refuses(cards.cmd_evidence, evidence_args(image=self.file("shot2.png", png(2, 2))))

    def test_a_planted_temp_link_is_never_written_through(self):
        self.add(image=self.file("first.png", PNG))
        target = os.path.join(self.tmp.name, "victim.txt")
        with open(target, "w") as handle:
            handle.write("keep")
        data = png(3, 3)
        name = f"t7-SHE-1-{__import__('hashlib').sha256(data).hexdigest()[:16]}.png"
        os.symlink(target, os.path.join(self.store, f".{name}.{os.getpid()}.tmp"))
        self.add(image=self.file("second.png", data))
        with open(target) as handle:
            self.assertEqual(handle.read(), "keep")
        self.assertEqual(self.items()[-1]["file"], name)

    def test_only_regular_files_under_the_size_cap(self):
        fifo = os.path.join(self.tmp.name, "fifo.png")
        os.mkfifo(fifo)
        started = time.time()
        self.refuses(cards.cmd_evidence, evidence_args(image=fifo))
        self.assertLess(time.time() - started, 2)
        os.symlink("/dev/zero", os.path.join(self.tmp.name, "zero.png"))
        self.refuses(cards.cmd_evidence, evidence_args(image=os.path.join(self.tmp.name, "zero.png")))
        self.refuses(cards.cmd_evidence, evidence_args(image=self.tmp.name))
        self.refuses(cards.cmd_evidence, evidence_args(image=os.path.join(self.tmp.name, "missing.png")))
        self.refuses(cards.cmd_evidence, evidence_args(image=self.file("big.png", PNG + b"\0" * cards.IMAGE_MAX)))
        self.assertEqual(self.doc()["cards"].get("t7/SHE-1", {}).get("evidence", []), [])

    def test_a_stored_file_that_grew_or_changed_is_not_served(self):
        self.add(image=self.file("shot.png", PNG))
        stored = os.path.join(self.store, self.items()[0]["file"])
        with open(stored, "wb") as handle:
            handle.write(b"<html>")
        self.refuses(cards.cmd_evidence_image, ns(id="SHE-1", n=1))
        self.refuses(cards.cmd_evidence_image, ns(id="SHE-1", n=2))

    def test_test_runs_keep_passed_and_failed(self):
        self.add(test="unit: 37/0")
        self.add(test="e2e: 12 / 3")
        self.add(test="smoke ok")
        first, second, third = self.items()
        self.assertEqual((first["passed"], first["failed"]), (37, 0))
        self.assertEqual((second["passed"], second["failed"]), (12, 3))
        self.assertEqual((third["passed"], third["failed"]), (None, None))

    def test_links_must_be_http(self):
        self.add(link="https://example.test/deploy/1", label="Deploy check")
        self.add(link="https://example.test/x")
        self.assertEqual([i["label"] for i in self.items()], ["Deploy check", "example.test"])
        for bad in ("javascript:alert(1)", "file:///etc/passwd", "https://a b", "ftp://x.test/", "//x.test"):
            self.refuses(cards.cmd_evidence, evidence_args(link=bad))

    def test_exactly_one_kind_per_call(self):
        self.refuses(cards.cmd_evidence, evidence_args())
        self.refuses(cards.cmd_evidence, evidence_args(test="a: 1/0", link="https://x.test/"))
        self.refuses(cards.cmd_evidence, evidence_args(test="a: 1/0", clear=True))

    def test_only_the_newest_twelve_stay_and_dropped_images_leave_the_disk(self):
        self.add(image=self.file("first.png", PNG))
        first = self.items()[0]["file"]
        for n in range(12):
            self.add(test=f"run {n}: {n}/0")
        items = self.items()
        self.assertEqual(len(items), 12)
        self.assertEqual(items[0]["text"], "run 0: 0/0")
        self.assertFalse(os.path.exists(os.path.join(self.store, first)))

    def test_the_same_image_twice_survives_dropping_one_copy(self):
        path = self.file("shot.png", PNG)
        self.add(image=path)
        self.add(image=path)
        self.assertEqual(self.items()[0]["file"], self.items()[1]["file"])
        for n in range(11):
            self.add(test=f"t{n}: 1/0")
        self.assertEqual(len(self.items()), 12)
        self.assertTrue(os.path.exists(os.path.join(self.store, self.items()[0]["file"])))

    def test_clear_removes_items_and_files(self):
        self.add(image=self.file("shot.png", PNG))
        name = self.items()[0]["file"]
        self.add(clear=True)
        self.assertEqual(self.items(), [])
        self.assertFalse(os.path.exists(os.path.join(self.store, name)))

    def test_a_tampered_file_name_in_the_document_is_never_read_or_deleted(self):
        victim = self.file("victim", PNG)
        self.add(test="a: 1/0")

        def forge(doc):
            doc["cards"]["t7/SHE-1"]["evidence"] = [{"kind": "image", "file": "../victim", "mime": "image/png"}]

        cards.change(forge)
        self.refuses(cards.cmd_evidence_image, ns(id="SHE-1", n=1))
        for name in ("..", "."):
            cards.change(lambda doc, name=name: doc["cards"]["t7/SHE-1"].update(
                evidence=[{"kind": "image", "file": name, "mime": "image/png"}]))
            self.refuses(cards.cmd_evidence_image, ns(id="SHE-1", n=1))
        self.add(clear=True)
        self.assertTrue(os.path.exists(victim))


PANEL = os.path.join(HERE, "..", "mods", "sheprd-panel", "main.js")

# Hosts that point inside the machine or its network, in the forms a URL parser also accepts.
INTERNAL = [
    "http://localhost/", "http://LOCALHOST:8080/", "http://localhost./", "http://app.localhost/", "http://a.b.localhost./",
    "http://127.0.0.1/", "http://127.255.255.254/", "http://0x7f.1/", "http://0177.0.0.1/", "http://2130706433/",
    "http://127.1/", "http://0.0.0.0/", "http://0/",
    "http://[::1]/", "http://[::]/", "http://[0:0:0:0:0:0:0:1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/",
    "http://[::ffff:10.1.2.3]/", "http://[::127.0.0.1]/",
    "http://10.0.0.1/", "http://10.255.255.255/", "http://172.16.0.1/", "http://172.31.255.255/", "http://192.168.1.1/",
    "http://169.254.169.254/", "http://100.64.0.1/", "http://100.127.255.255/",
    "http://[fc00::1]/", "http://[fd12:3456::1]/", "http://[fe80::1]/", "http://[febf::1]/", "http://[fe80::1%25eth0]/",
]


@unittest.skipUnless(shutil.which("node"), "node is needed to run the panel's filter block")
class PanelFilterTests(unittest.TestCase):
    """The panel's status filter: its marked block of main.js, run in node."""

    def run_js(self, body):
        with open(PANEL) as handle:
            source = handle.read()
        block = source.split("// filter:begin", 1)[1].split("// filter:end", 1)[0].split("\n", 1)[1]
        script = ('const live = (q) => q.state === "open" || q.state === "staged" || q.state === "sending";\n'
                  + block + "\n" + body)
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_every_status_maps_to_one_chip_and_unknown_ones_only_show_under_all(self):
        out = self.run_js('''
          const card = (status, extra = {}) => ({ status, done: false, questions: [], ...extra });
          const names = ["needs", "working", "review", "blocked", "done", "all"];
          const where = (c) => names.filter((n) => cardMatches(c, n));
          console.log(JSON.stringify({
            "in-progress": where(card("in-progress")), working: where(card("Working")), running: where(card("running")),
            review: where(card("review")), prOpen: where(card("PR open")), verify: where(card("verify")),
            blocked: where(card("blocked")), stopped: where(card("stopped")),
            done: where(card("done")), toDeploy: where(card("to-deploy")),
            flagged: where(card("x", { done: true })),
            unknown: where(card("idle")), none: where(card(null)),
          }));
        ''')
        self.assertEqual(out["in-progress"], ["working", "all"])
        self.assertEqual(out["working"], ["working", "all"])
        self.assertEqual(out["running"], ["working", "all"])
        self.assertEqual((out["review"], out["prOpen"], out["verify"]), (["review", "all"],) * 3)
        self.assertEqual((out["blocked"], out["stopped"]), (["blocked", "all"],) * 2)
        self.assertEqual((out["done"], out["toDeploy"], out["flagged"]), (["done"],) * 3)
        self.assertEqual((out["unknown"], out["none"]), (["all"], ["all"]))

    def test_open_questions_need_you_whatever_the_status_and_keep_a_done_card_visible(self):
        out = self.run_js('''
          const q = (state) => ({ state });
          const cards = [
            { status: "working", done: false, questions: [q("open")] },
            { status: "done", done: true, questions: [q("open")] },
            { status: "review", done: false, questions: [q("answered"), q("sent"), q("dismissed")] },
            { status: "done", done: true, questions: [] },
            { status: "weird", done: false, questions: [] },
          ];
          console.log(JSON.stringify(filterCounts(cards)));
        ''')
        self.assertEqual(out, {"needs": 2, "working": 1, "review": 1, "blocked": 0, "done": 2, "all": 4})

    def run_url(self, urls):
        with open(PANEL) as handle:
            source = handle.read()
        block = source.split("// url:begin", 1)[1].split("// url:end", 1)[0].split("\n", 1)[1]
        script = block + f"\nconsole.log(JSON.stringify({json.dumps(urls)}.map((u) => safeUrl(u))));"
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_only_plain_http_urls_reach_xdg_open(self):
        good = ["https://example.test/a?b=1", "http://example.test:8080/x", "https://8.8.8.8/x", "https://[2606:4700::1111]/",
                "https://172.32.0.1/", "https://172.15.255.255/", "https://100.63.0.1/", "https://192.169.0.1/", "https://notlocalhost.test/"]
        bad = ["file:///home/me/x.desktop", "ssh://host/", "javascript:alert(1)", "data:text/html,x", "ftp://x.test/",
               "custom-handler://run?x", "-https://x.test", "--help", "//x.test", "https://", "https://a b.test",
               "https://x.test/\nsecond", "", "x" * 10, "https://example.test/" + "a" * 2100, "mailto:a@b.test", "vscode://file/etc"] + INTERNAL
        for url, out in zip(good + bad, self.run_url(good + bad)):
            if url in good:
                self.assertTrue(out["href"].startswith(url.split("://")[0] + "://"))
            else:
                self.assertIsNone(out, url)
        self.assertEqual(self.run_url(good)[0]["host"], "example.test")
        self.assertEqual(self.run_url(good)[1]["host"], "example.test:8080")

    def test_the_opened_url_is_the_parsed_one_not_the_raw_string(self):
        out = self.run_url(["HTTPS://Example.TEST:443/a b".replace(" ", "%20"), "https://example.test/x\\y", "http://user:pw@example.test/?q=\u00e9"])
        self.assertEqual(out[0]["href"], "https://example.test/a%20b")
        self.assertEqual(out[1]["href"], "https://example.test/x/y")
        self.assertEqual(out[2]["href"], "http://user:pw@example.test/?q=%C3%A9")

    def test_every_xdg_open_in_the_panel_goes_through_the_check(self):
        with open(PANEL) as handle:
            source = handle.read()
        self.assertEqual(source.count('exec("xdg-open"'), 1)
        self.assertIn('exec("xdg-open", [safe.href])', source)

    def test_the_tabs_and_their_remembered_choice_are_wired_in_the_panel(self):
        with open(PANEL) as handle:
            source = handle.read()
        # A saved mode other than "agent" (the old "all" included) opens the Inbox.
        self.assertIn('stored("mode", "agent") === "agent" ? "agent" : "inbox"', source)
        self.assertIn('store("mode", mode)', source)
        self.assertRegex(source, r"const stored = .*try \{ return localStorage")

    def test_the_reader_runs_only_ids_that_match_a_reference_pattern(self):
        with open(PANEL) as handle:
            source = handle.read()
        block = source.split("async function refCommand", 1)[1].split("\n}\n", 1)[0]
        script = (f"""
          const home = () => "/h";
          const readTextFile = async () => {json.dumps(REFS_TOML)};
          async function refCommand{block}
          }}
          (async () => {{
            const out = [];
            for (const id of {json.dumps(["HZ-018", "session", "HZ-1;id", "HZ-1 $(id)", "hz-018", "ABCDEFG-1"])}) out.push(await refCommand(id));
            console.log(JSON.stringify(out));
          }})();
        """)
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(result.stdout), ["pt-show HZ-018", None, None, None, None, None])


REFS_TOML = """# refs
[[refs]]
name = "ProjectsTasks"
pattern = "[A-Z]{2,5}-\\\\d+"
command = "pt-show {id}"

[[status]]
name = "card"
command = "pt-status"
"""


class WritebackEdgeTests(unittest.TestCase):
    def test_empty_front_matter_gets_status_inside_it(self):
        self.assertEqual(cards.set_status("---\n---\nbody\n\n---\n", "done"), "---\nstatus: done\n---\nbody\n\n---\n")

    def test_decisions_heading_inside_a_code_fence_is_ignored(self):
        text = "# T\n\n```md\n## Decisions\n```\n\n## Decisions\n\n- a\n"
        out = cards.add_decisions(text, ["b"])
        self.assertIn("```md\n## Decisions\n```", out)
        self.assertTrue(out.endswith("- a\n- b\n"))

    def test_crlf_and_bom_survive(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, "p"))
            path = os.path.join(root, "p", "SHE-2.md")
            with open(path, "w", newline="") as f:
                f.write("﻿" + TASK.replace("SHE-1", "SHE-2").replace("\n", "\r\n"))
            cards.writeback_config = lambda: {"markdown_path": "{root}/{project}/{id}.md", "root": root, "projects": {"SHE": "p"}}
            card = {"id": "SHE-2", "decisions": [{"text": "x"}], "summary": None, "done_at": "2026-11-01T00:00:00+00:00"}
            self.assertTrue(cards.writeback(card)["ok"])
            with open(path, "rb") as f:
                raw = f.read()
        self.assertTrue(raw.startswith(b"\xef\xbb\xbf---\r\n"))
        self.assertNotIn(b"\n", raw.replace(b"\r\n", b""))
        self.assertIn(b"status: done\r\n", raw)
        self.assertIn(b"- x\r\n", raw)



def itertools_count(start=0.0, step=1.0):
    """A clock that moves one second per call: waits time out without sleeping."""
    t = start
    while True:
        yield t
        t += step


class ClosedAgentTests(unittest.TestCase):
    """The closed-agents list: records from `cards seen`, liveness from the core's terminal list."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        patcher = unittest.mock.patch.object(cards, "AGENTS_DIR", self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.sessions = {}
        for name, fake in (("session_of_pid", lambda pid: self.sessions.get(pid)),):
            p = unittest.mock.patch.object(cards, name, fake)
            p.start()
            self.addCleanup(p.stop)

    def record(self, terminal, born, session, **extra):
        transcript = os.path.join(self.dir, f"{session}.jsonl")
        open(transcript, "w").close()
        rec = {"terminal": terminal, "born": born, "session": session, "transcript": transcript,
               "argv": ["/x/claude", "--permission-mode", "auto"], "app": "claude-code", "name": f"n-{terminal}",
               "labels": {"herdr.space": "sp1", "herdr.tab": "tb1"}, "seen_at": "2026-11-28T09:00:00+00:00", **extra}
        return cards.write_record(rec)

    def closed(self, terminals):
        core = unittest.mock.Mock()
        core.call.return_value = {"terminals": terminals}
        with unittest.mock.patch.object(cards, "Core", return_value=core):
            return cards.closed_records()

    def test_a_live_terminal_running_its_session_is_not_closed(self):
        self.record("t1", 5, "s1")
        self.sessions[42] = "s1"
        live = {"address": "t1", "created_ms": 5, "state": "live", "foreground": {"pid": 42, "argv": ["/x/claude"]}}
        self.assertEqual(self.closed([live]), [])

    def test_a_gone_terminal_or_a_shell_left_behind_is_closed(self):
        self.record("t1", 5, "s1")
        self.record("t2", 6, "s2")
        shell = {"address": "t2", "created_ms": 6, "state": "live", "finished_ms": None,
                 "foreground": {"pid": 7, "argv": ["bash"]}}
        got = {r["key"]: r for r in self.closed([shell])}
        self.assertEqual(set(got), {"t1@5", "t2@6"})
        self.assertEqual(got["t1@5"]["closed_by"], "gone")
        self.assertTrue(got["t1@5"]["resumable"])

    def test_a_session_resumed_elsewhere_keeps_its_old_record_until_the_new_one_lands(self):
        key = self.record("t1", 5, "s1")
        self.sessions[9] = "s1"
        moved = {"address": "t9", "created_ms": 99, "state": "live", "foreground": {"pid": 9, "argv": ["/x/claude"]}}
        self.assertEqual(self.closed([moved]), [])
        self.assertTrue(os.path.exists(os.path.join(self.dir, f"{key}.json")))  # t9 has no record yet
        self.record("t9", 99, "s1")
        self.assertEqual(self.closed([moved]), [])
        self.assertFalse(os.path.exists(os.path.join(self.dir, f"{key}.json")))

    def test_a_brought_back_record_waits_out_the_start_then_returns_if_it_failed(self):
        self.record("t1", 5, "s1", brought_back_at=cards.now())
        self.assertEqual(self.closed([]), [])
        self.record("t1", 5, "s1", brought_back_at="2026-01-01T00:00:00+00:00", brought_back_to="t7", brought_back_born=9)
        self.assertEqual([r["key"] for r in self.closed([])], ["t1@5"])
        again = {"address": "t7", "created_ms": 9, "state": "live", "foreground": {"pid": 70, "argv": ["pi"]}}
        self.assertEqual(self.closed([again]), [])
        reused = {**again, "created_ms": 10}  # the address after a core restart: another terminal
        self.assertEqual([r["key"] for r in self.closed([reused])], ["t1@5"])

    def test_a_name_running_a_newer_session_supersedes_the_closed_one(self):
        self.record("t1", 5, "s-old")
        self.sessions[4] = "s-new"
        fresh = {"address": "t4", "created_ms": 8, "state": "live", "name": "n-t1", "foreground": {"pid": 4, "argv": ["/x/claude"]}}
        (got,) = self.closed([fresh])
        self.assertTrue(got["superseded"])
        with unittest.mock.patch.object(cards, "closed_records", return_value=[got]), \
                self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            cards.cmd_bring_back(argparse.Namespace(key="t1@5", force=False))

    def test_of_two_closed_sessions_with_one_name_only_the_newer_comes_back(self):
        self.record("t1", 5, "s-old", seen_at="2026-11-20T09:00:00+00:00")
        self.record("t4", 8, "s-new", name="n-t1", seen_at="2026-11-27T09:00:00+00:00")
        got = {r["key"]: r["superseded"] for r in self.closed([])}
        self.assertEqual(got, {"t1@5": True, "t4@8": False})

    def test_a_second_bring_back_of_the_same_record_is_refused(self):
        with cards.claimed("t1@5"):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                with cards.claimed("t1@5"):
                    pass
        with cards.claimed("t1@5"):
            pass  # released

    def test_no_launch_prompt_is_stored_and_no_command_line_leaves_the_machine(self):
        argv = ["/x/claude", "--permission-mode", "auto", "do the secret thing", "--name", "LF · QA", "--model", "opus"]
        self.assertEqual(cards.stored_argv(argv, "claude-code"),
                         ["/x/claude", "--permission-mode", "auto", "--name", "LF · QA", "--model", "opus"])
        self.record("t1", 5, "s1", argv=argv)
        (got,) = self.closed([])
        self.assertNotIn("argv", cards.public(got))
        self.assertEqual(cards.public(got)["program"], "claude")
        self.assertEqual(os.stat(self.dir).st_mode & 0o777, 0o700)

    def close(self, states, sent=0, jobs=(), force=False, save=True, start="idle"):
        """cmd_close against a fake terminal whose status goes through `states` on each hc get."""
        seq = iter([start, *states])
        last = {"v": start}
        def get(*_a, **_k):
            last["v"] = next(seq, last["v"])
            return {"address": "t1", "created_ms": 5, "state": "live", "status": {"state": last["v"]},
                    "foreground": {"pid": 42, "argv": ["/x/claude"]}, "labels": {"herdr.space": "sp"}}
        runs = []
        def run(cmd, **_k):
            runs.append(cmd[1])
            return subprocess.CompletedProcess(cmd, sent if cmd[1] == "send" else 0, "", "refused" if sent else "")
        args = argparse.Namespace(terminal_ref="t1", force=force, save=save, save_timeout=4, space_name=None, tab_name=None, project=None)
        with unittest.mock.patch.object(cards, "hc_json", side_effect=get), \
                unittest.mock.patch.object(cards.subprocess, "run", side_effect=run), \
                unittest.mock.patch.object(cards, "running_jobs", return_value=list(jobs)), \
                unittest.mock.patch.object(cards.time, "sleep"), \
                unittest.mock.patch.object(cards.time, "time", side_effect=itertools_count()), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            try:
                cards.cmd_close(args)
                return "closed", runs
            except SystemExit:
                return "refused", runs

    def test_close_kills_only_after_the_agent_saved(self):
        self.assertEqual(self.close(["working", "working", "idle"]), ("closed", ["send", "kill", "rm"]))

    def test_a_turn_started_right_before_the_kill_keeps_it_alive(self):
        self.assertEqual(self.close(["working", "idle", "working"]), ("refused", ["send"]))

    def test_close_leaves_alone_a_blocked_agent_a_refused_send_or_a_save_never_seen(self):
        self.assertEqual(self.close([], start="blocked")[0], "refused")
        self.assertEqual(self.close(["working", "idle"], sent=1), ("refused", ["send"]))
        self.assertEqual(self.close(["idle"] * 500), ("refused", ["send"]))

    def test_close_leaves_alone_an_agent_still_working_or_running_jobs(self):
        self.assertEqual(self.close(["working"] * 500), ("refused", ["send"]))
        self.assertEqual(self.close(["working", "idle"], jobs=["pid 9: npm test"]), ("refused", ["send"]))
        self.assertEqual(self.close([], jobs=["pid 9: npm test"], force=True)[0], "closed")

    def test_a_terminal_id_reused_after_a_core_restart_is_another_agent(self):
        self.record("t1", 5, "s1")
        self.sessions[3] = "other"
        reused = {"address": "t1", "created_ms": 77, "state": "live", "foreground": {"pid": 3, "argv": ["/x/claude"]}}
        self.assertEqual([r["key"] for r in self.closed([reused])], ["t1@5"])

    def test_resume_keeps_mode_and_name_and_drops_the_old_resume(self):
        argv = cards.resume_argv({"argv": ["claude", "--permission-mode", "auto", "--resume", "old", "--name", "LF · QA", "hi"],
                                  "session": "S", "app": "claude-code"})
        self.assertEqual(argv[:7], ["claude", "--permission-mode", "auto", "--name", "LF · QA", "--resume", "S"])
        self.assertNotIn("old", argv)
        self.assertNotIn("hi", argv)

    def test_a_non_claude_agent_runs_its_command_again(self):
        self.assertEqual(cards.resume_argv({"argv": ["pi", "--x"], "session": None, "app": "pi"}), ["pi", "--x"])

    def test_only_record_keys_name_files(self):
        for bad in ("../x@1", "t1@1/../../etc", "t1", "t1@x", ""):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                cards.record_file(bad)
        self.assertTrue(cards.record_file("t1@123").endswith("t1@123.json"))

    def test_seen_skips_helpers_without_a_space_or_a_name(self):
        self.assertFalse(cards.worth_keeping({"labels": {}, "name": None}))
        self.assertTrue(cards.worth_keeping({"labels": {"herdr.space": "sp"}}))
        self.assertTrue(cards.worth_keeping({"labels": {}, "name": "lf-qa"}))

    def test_the_sidebar_wires_close_bring_back_and_delete(self):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as f:
            js = f.read()
        for needle in ('"close", terminal, "--save"', '"bring-back", row.rec.key', '"forget", row.rec.key',
                       '"closed", "--json"', "Close, keep for later", "closedAgents(", "this.closedRow(t, r, detailed"):
            self.assertIn(needle, js)


class OffloadTests(unittest.TestCase):
    """`cards offload` / `resume`: the Claude process ends, the row (and when it can, the terminal) stays."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        for target, name, value in ((cards, "AGENTS_DIR", self.dir),
                                    (cards, "session_of_pid", lambda pid: self.sessions.get(pid))):
            p = unittest.mock.patch.object(target, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.sessions = {42: "s1"}
        self.transcript = os.path.join(self.dir, "s1.jsonl")
        with open(self.transcript, "w") as f:
            for role, text in (("user", "fix the login"), ("assistant", "Fixed and pushed.")):
                content = [{"type": "text", "text": text}]
                f.write(json.dumps({"type": role, "message": {"content": content}, "timestamp": "2026-12-13T10:00:00Z"}) + "\n")

    def terminal(self, shell=True, state="idle", pid=42, fg="claude"):
        return {"address": "t1", "created_ms": 5, "state": "live", "title": "LF · QA", "name": "lf-qa",
                "argv": ["bash"] if shell else ["/x/claude"], "pid": 10 if shell else 42,
                "status": {"state": state, "app": "claude-code"}, "labels": {"herdr.space": "sp1", "herdr.tab": "tb1"},
                "foreground": {"pid": pid, "argv": [fg, "--permission-mode", "auto", "--resume", "s0"] if fg == "claude" else [fg]},
                "cwd": "/root/x"}

    def listed(self, terminals):
        core = unittest.mock.Mock()
        core.call.return_value = {"terminals": terminals}
        with unittest.mock.patch.object(cards, "Core", return_value=core):
            return cards.agent_records()

    def offload(self, t, force=False, keep_shell=False, shell_jobs=()):
        args = argparse.Namespace(terminal_ref="t1", force=force, save=False, save_timeout=4, space_name="LF",
                                  tab_name="qa", tab_index=2, project="LF", order=3, keep_shell=keep_shell)
        runs = []
        def run(cmd, **_k):
            runs.append(cmd[1] if cmd[0] != "x" else cmd)
            return subprocess.CompletedProcess(cmd, 0, "line 1\nline 2\n", "")
        ended = unittest.mock.Mock(return_value=True)
        with unittest.mock.patch.object(cards, "hc_json", return_value=t), \
                unittest.mock.patch.object(cards.subprocess, "run", side_effect=run), \
                unittest.mock.patch.object(cards, "running_jobs", return_value=[]), \
                unittest.mock.patch.object(cards, "shell_jobs", return_value=list(shell_jobs)), \
                unittest.mock.patch.object(cards, "find_transcript", return_value=self.transcript), \
                unittest.mock.patch.object(cards, "end_claude", ended), \
                unittest.mock.patch.object(cards, "wait_state", return_value={}), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            try:
                cards.cmd_offload(args)
                return "offloaded", runs, ended.called
            except SystemExit as exit_:
                return f"refused {exit_.code}", runs, ended.called

    def test_an_idle_agent_under_a_shell_ends_claude_then_its_terminal_and_keeps_its_place(self):
        # One way to put an agent away: Claude ends cleanly, then its terminal (and tab) goes.
        self.assertEqual(self.offload(self.terminal()), ("offloaded", ["read", "kill", "rm"], True))
        (rec,) = cards.read_records()
        self.assertEqual(rec["session"], "s1")
        self.assertFalse(rec["offload"]["in_place"])
        self.assertEqual((rec["offload"]["tab_index"], rec["offload"]["order"], rec["offload"]["project"]), (2, 3, "LF"))
        self.assertEqual([m["text"] for m in rec["offload"]["messages"]], ["fix the login", "Fixed and pushed."])
        self.assertEqual(rec["offload"]["screen"], "line 1\nline 2")

    def test_jobs_of_its_shell_are_asked_about_first(self):
        # `npm run dev &` then `claude` in one terminal: ending the terminal would end the server.
        jobs = ["pid 5: npm run dev"]
        self.assertEqual(self.offload(self.terminal(), shell_jobs=jobs), ("refused 3", [], False))
        self.assertEqual(cards.read_records(), [])
        self.assertEqual(self.offload(self.terminal(), shell_jobs=jobs, keep_shell=True)[0], "offloaded")

    def test_keep_shell_ends_only_its_claude(self):
        self.assertEqual(self.offload(self.terminal(), keep_shell=True), ("offloaded", ["read"], True))
        self.assertTrue(cards.read_records()[0]["offload"]["in_place"])

    def test_a_working_agent_is_asked_about_first(self):
        self.assertEqual(self.offload(self.terminal(state="working")), ("refused 2", [], False))
        self.assertEqual(cards.read_records(), [])
        self.assertEqual(self.offload(self.terminal(state="working"), force=True)[0], "offloaded")

    def test_claude_running_as_the_terminal_itself_ends_the_terminal(self):
        self.assertEqual(self.offload(self.terminal(shell=False)), ("offloaded", ["read", "kill", "rm"], False))
        self.assertFalse(cards.read_records()[0]["offload"]["in_place"])

    def test_not_claude_is_refused(self):
        self.assertEqual(self.offload(self.terminal(fg="bash", pid=10))[0], "refused 1")

    def test_offloaded_rows_wait_in_place_not_under_closed_and_leave_their_text_on_the_machine(self):
        self.offload(self.terminal())
        shell = self.terminal(pid=10, fg="bash")
        closed, offloaded = self.listed([shell])
        self.assertEqual(closed, [])
        self.assertEqual([r["key"] for r in offloaded], ["t1@5"])
        self.assertTrue(offloaded[0]["in_place_alive"])
        out = cards.public_offloaded(offloaded[0])
        self.assertNotIn("argv", out)
        self.assertNotIn("messages", out["offload"])
        self.assertNotIn("screen", out["offload"])
        self.assertFalse(self.listed([])[1][0]["in_place_alive"])  # its terminal went away too

    def test_resumed_by_hand_it_is_an_ordinary_record_again(self):
        self.offload(self.terminal())
        closed, offloaded = self.listed([self.terminal()])
        self.assertEqual((closed, offloaded), ([], []))
        self.assertNotIn("offloaded_at", cards.read_records()[0])

    def resume(self, alive):
        self.offload(self.terminal())
        shell = self.terminal(pid=10, fg="bash")
        back = self.terminal()
        sent = []
        def run(cmd, **_k):
            if cmd[1] == "run":
                sent.append(("run", cmd[cmd.index("--") + 1:], "--name" in cmd))
                return subprocess.CompletedProcess(cmd, 0, json.dumps({"address": "t9"}), "")
            sent.append((cmd[1], cmd[2], cmd[-1]))
            return subprocess.CompletedProcess(cmd, 0, "", "")
        def get(ref, **_k):
            return shell if alive and ref == "t1" else None
        with unittest.mock.patch.object(cards, "agent_records", return_value=([], [r for r in cards.read_records()])), \
                unittest.mock.patch.object(cards, "hc_json", side_effect=lambda _c, ref, **k: get(ref)), \
                unittest.mock.patch.object(cards.subprocess, "run", side_effect=run), \
                unittest.mock.patch.object(cards, "wait_state", return_value=back), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            cards.cmd_resume(argparse.Namespace(ref="t1"))
        return sent, json.loads(out.getvalue())

    def test_resume_types_the_same_session_into_its_own_shell(self):
        sent, out = self.resume(alive=True)
        self.assertEqual(sent, [("send", "t1", "claude --permission-mode auto --resume s1")])
        self.assertEqual((out["resumed"], out["in_place"]), ("t1", True))
        self.assertNotIn("offloaded_at", cards.read_records()[0])

    def test_with_its_terminal_gone_resume_starts_a_login_shell_in_its_space_with_its_name(self):
        sent, out = self.resume(alive=False)
        self.assertEqual(sent[0], ("run", ["bash", "-l"], True))
        self.assertEqual(sent[1], ("send", "t9", "claude --permission-mode auto --resume s1"))
        self.assertEqual((out["resumed"], out["in_place"]), ("t9", False))
        self.assertEqual(cards.read_records()[0]["brought_back_to"], "t9")

    def test_preview_shows_what_it_said_when_offloaded(self):
        self.offload(self.terminal())
        with contextlib.redirect_stdout(io.StringIO()) as out:
            cards.cmd_preview(argparse.Namespace(key="t1@5", messages=1))
        got = json.loads(out.getvalue())
        self.assertEqual([m["text"] for m in got["messages"]], ["Fixed and pushed."])
        self.assertEqual(got["screen"], "line 1\nline 2")


    def test_a_list_during_the_offload_leaves_it_alone(self):
        # The record is written before Claude ends; a poll in between must not take it for a resume.
        self.offload(self.terminal())
        rec = cards.read_records()[0]
        rec["offload_pending"] = cards.now()
        cards.write_record(rec)
        self.assertEqual(self.listed([self.terminal()]), ([], []))  # still running its session
        self.assertIn("offloaded_at", cards.read_records()[0])
        self.assertNotIn("offload_pending", self.offload_done())

    def offload_done(self):
        self.offload(self.terminal())
        return cards.read_records()[0]

    def test_another_claude_typed_into_its_shell_is_another_agent(self):
        self.offload(self.terminal())
        self.sessions[77] = "s-other"
        other = self.terminal(pid=77)
        closed, offloaded = self.listed([other])
        self.assertEqual(closed, [])
        self.assertEqual([r["key"] for r in offloaded], ["t1@5"])
        self.assertTrue(offloaded[0]["address_taken"])
        self.assertFalse(offloaded[0]["in_place_alive"])
        # The new session's hook record moves the offloaded one aside instead of writing over it.
        with unittest.mock.patch.object(cards, "hc_json", return_value=other), \
                unittest.mock.patch.object(cards, "read_records", wraps=cards.read_records):
            cards.cmd_seen(argparse.Namespace(terminal="t1", session="s-other", cwd=None, transcript=None, app=None, force=True))
        recs = {r["session"]: r for r in cards.read_records()}
        self.assertEqual(set(recs), {"s1", "s-other"})
        self.assertIn("offloaded_at", recs["s1"])
        self.assertNotEqual(recs["s1"]["key"], "t1@5")
        self.assertNotIn("offloaded_at", recs["s-other"])

    def test_the_same_session_seen_again_is_no_longer_offloaded(self):
        self.offload(self.terminal())
        with unittest.mock.patch.object(cards, "hc_json", return_value=self.terminal()):
            cards.cmd_seen(argparse.Namespace(terminal="t1", session="s1", cwd=None, transcript=None, app=None, force=True))
        (rec,) = cards.read_records()
        self.assertNotIn("offloaded_at", rec)

    def test_resumed_elsewhere_it_is_an_ordinary_record_again(self):
        self.offload(self.terminal())
        self.sessions[90] = "s1"
        elsewhere = {**self.terminal(pid=90), "address": "t9", "created_ms": 99}
        self.assertEqual(self.listed([elsewhere])[1], [])
        self.assertNotIn("offloaded_at", cards.read_records()[0])

    def test_a_shell_at_its_address_from_another_start_is_not_its_terminal(self):
        # Same address, other created_ms (a core restart reused t1): resume must not type into it.
        self.offload(self.terminal())
        stranger = {**self.terminal(pid=10, fg="bash"), "created_ms": 6}
        sent = []
        def run(cmd, **_k):
            sent.append(cmd[1])
            return subprocess.CompletedProcess(cmd, 0, json.dumps({"address": "t9"}), "")
        with unittest.mock.patch.object(cards, "agent_records", return_value=([], cards.read_records())), \
                unittest.mock.patch.object(cards, "hc_json", return_value=stranger), \
                unittest.mock.patch.object(cards.subprocess, "run", side_effect=run), \
                unittest.mock.patch.object(cards, "wait_state", return_value=self.terminal()), \
                contextlib.redirect_stdout(io.StringIO()):
            cards.cmd_resume(argparse.Namespace(ref="t1"))
        self.assertEqual(sent[0], "run")  # a new terminal, not a send into the stranger


class ViewKeysTests(unittest.TestCase):
    def test_the_show_closed_toggle_is_a_view_key(self):
        # The header's show-closed button writes it with `cards view-set`.
        self.assertIn("show_closed", cards.VIEW_KEYS)


class ImportSessionsTests(unittest.TestCase):
    """`cards import-sessions`: past Claude sessions into the closed list, one per agent."""

    def setUp(self):
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home)
        self.projects = os.path.join(self.home, ".claude", "projects", "-root-x")
        os.makedirs(self.projects)
        os.makedirs(os.path.join(self.home, ".claude", "sessions"))
        for target, value in ((os.environ, {**os.environ, "HOME": self.home}),):
            p = unittest.mock.patch.dict(target, value)
            p.start()
            self.addCleanup(p.stop)
        p = unittest.mock.patch.object(cards, "AGENTS_DIR", os.path.join(self.home, "agents"))
        p.start()
        self.addCleanup(p.stop)
        self.clock = 0

    def transcript(self, sid, prompts=("a", "b", "c"), title=None, entrypoint="cli", mode="auto", sub=False, live=False):
        self.clock += 60
        stamp = dt.datetime.fromtimestamp(time.time() - 3600 + self.clock, dt.timezone.utc).isoformat().replace("+00:00", "Z")
        lines = [{"type": "user", "entrypoint": entrypoint, "cwd": "/root/Projects/x", "sessionId": sid, "isMeta": True,
                  "message": {"content": "<command-name>/clear</command-name>"}, "timestamp": stamp}]
        lines += [{"type": "user", "entrypoint": entrypoint, "sessionId": sid, "message": {"content": [{"type": "text", "text": p}]},
                   "timestamp": stamp} for p in prompts]
        if title:
            lines.append({"type": "custom-title", "customTitle": title, "sessionId": sid})
        if mode:
            lines.append({"type": "permission-mode", "permissionMode": mode, "sessionId": sid})
        lines.append({"type": "assistant", "sessionId": sid, "timestamp": stamp})
        folder = os.path.join(self.projects, "parent", "subagents") if sub else self.projects
        os.makedirs(folder, exist_ok=True)
        with open(os.path.join(folder, f"{sid}.jsonl"), "w") as handle:
            handle.write("\n".join(json.dumps(x) for x in lines) + "\n")
        if live:
            with open(os.path.join(self.home, ".claude", "sessions", f"{os.getpid()}.json"), "w") as handle:
                json.dump({"sessionId": sid}, handle)

    def test_one_session_per_agent_and_none_for_an_agent_running_now(self):
        self.transcript("old-mida", title="LF · Mida")
        self.transcript("new-mida", title="LF · Mida")
        self.transcript("cos-1", prompts=("<pasted_content id='a'>You are the chief of staff</pasted_content>", "x", "y"))
        self.transcript("cos-2", prompts=("<pasted_content id='b'>You are the chief of staff</pasted_content>", "x", "y"), live=True)
        self.transcript("chat", prompts=("why is the sidebar slow", "ok", "thanks"))
        got = {f["session"]: f for f in cards.import_candidates(14)}
        self.assertEqual(set(got), {"new-mida", "chat"})
        self.assertEqual(got["chat"]["first"], "why is the sidebar slow")

    def test_not_subagents_print_runs_dispatcher_lanes_short_chats_or_recorded_sessions(self):
        self.transcript("sub", sub=True)
        self.transcript("print", entrypoint="sdk-cli")
        self.transcript("lane", prompts=("You are a Claude Code orchestrator session on card X", "b", "c"))
        self.transcript("short", prompts=("hi",))
        self.transcript("kept", prompts=("already in the list", "b", "c"))
        cards.write_record({"terminal": "t1", "born": 1, "session": "kept"})
        self.assertEqual(cards.import_candidates(14), [])

    def test_write_makes_a_resumable_record_without_the_prompt_in_argv(self):
        self.transcript("pme", title="Pros · PME", mode="auto")
        found = cards.import_candidates(14)
        with contextlib.redirect_stdout(io.StringIO()):
            cards.cmd_import_sessions(argparse.Namespace(days=14, write=True))
        (rec,) = cards.read_records()
        self.assertEqual(rec["session"], "pme")
        self.assertEqual(rec["closed_by"], "imported")
        self.assertEqual(rec["argv"], ["claude", "--name", "Pros · PME", "--permission-mode", "auto"])
        self.assertTrue(rec["labels"]["herdr.space"].startswith("sp"))
        self.assertEqual(cards.resume_argv(rec)[-3:-1], ["--resume", "pme"])
        self.assertEqual(found[0]["transcript"], rec["transcript"])

    def test_a_dry_run_writes_nothing(self):
        self.transcript("chat")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cards.cmd_import_sessions(argparse.Namespace(days=14, write=False))
        self.assertIn("1 sessions would be added", out.getvalue())
        self.assertEqual(cards.read_records(), [])

    def test_a_preview_shows_the_last_messages_people_and_claude_wrote_not_tools(self):
        path = os.path.join(self.projects, "pv.jsonl")
        lines = [
            {"type": "user", "message": {"content": "first question"}, "timestamp": "t1"},
            {"type": "assistant", "message": {"content": [{"type": "text", "text": "an answer"}, {"type": "tool_use", "name": "Bash"}]}, "timestamp": "t2"},
            {"type": "user", "message": {"content": [{"type": "tool_result", "content": "secret output"}]}},
            {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Read"}]}},
            {"type": "user", "isMeta": True, "message": {"content": "meta"}},
            {"type": "user", "message": {"content": "x" * 5000}, "timestamp": "t3"},
            {"type": "assistant", "isSidechain": True, "message": {"content": [{"type": "text", "text": "a subagent"}]}},
        ]
        with open(path, "w") as handle:
            handle.write("\n".join(json.dumps(x) for x in lines) + "\n")
        got = cards.transcript_tail(path, 10)
        self.assertEqual([m["role"] for m in got], ["you", "claude", "you"])
        self.assertEqual(got[1]["text"], "an answer")
        self.assertTrue(got[2]["text"].endswith(" …") and len(got[2]["text"]) <= cards.PREVIEW_TEXT + 2)
        self.assertEqual([m["text"] for m in cards.transcript_tail(path, 1)], [got[2]["text"]])


@unittest.skipUnless(shutil.which("node"), "node is needed to run the sidebar's redraw block")
class RedrawTests(unittest.TestCase):
    """The sidebar never redraws itself in a loop: a render on unchanged data schedules nothing."""

    def run_js(self, steps):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        block = source.split("// redraw:begin", 1)[1].split("// redraw:end", 1)[0].split("\n", 1)[1]
        # Simulates the 1 s timer for 60 s: each tick that is due renders again, skipping steps(n) rows.
        script = block + f"""
const skipsOf = {steps};
let st = afterRender(undefined, skipsOf(0), 0), renders = 1;
for (let now = 1000; now <= 60000; now += 1000) {{
  if (!redrawDue(st, now)) continue;
  st = {{ ...st, tries: st.tries + 1, at: now }};
  st = afterRender(st, skipsOf(renders), now);
  renders++;
}}
console.log(renders);"""
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return int(result.stdout)

    def hover_renders(self, events, until):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        block = source.split("// redraw:begin", 1)[1].split("// redraw:end", 1)[0].split("\n", 1)[1]
        # events: [at_ms, address or null]; the hover timer ticks every HOVER_TICK_MS.
        script = block + f"""
const events = {json.dumps(events)};
let want = null, hovered = null, renders = [];
for (let now = 0; now <= {until}; now += 10) {{
  for (const [at, address] of events) if (at === now) want = {{ address, at }};
  if (now % HOVER_TICK_MS === 0 && hoverDue(want, hovered, now)) {{ hovered = want.address; renders.push(hovered); }}
}}
console.log(JSON.stringify(renders));"""
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_moving_the_mouse_over_the_list_redraws_once_it_rests(self):
        # The pointer crosses 20 rows, 30 ms each, then rests on the last: one redraw, not 20.
        crossing = [[i * 30, f"t{i}"] for i in range(20)]
        self.assertEqual(self.hover_renders(crossing, 2000), ["t19"])
        # Leaving the list: one more, to drop the hovered row's details and ★.
        self.assertEqual(self.hover_renders(crossing + [[1000, None]], 2000), ["t19", None])
        # Resting on no row from the start draws nothing.
        self.assertEqual(self.hover_renders([[0, None]], 2000), [])

    def test_the_hover_timer_is_registered_in_init_and_the_age_marks(self):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        init = source.split("export default class SheprdSidebar", 1)[1].split("  init(", 1)[1].split("\n  render(", 1)[0]
        tick = init.split("cx.timer.every(HOVER_TICK_MS", 1)
        self.assertEqual(len(tick), 2, "the hover timer must be registered in init")
        self.assertIn("hoverDue(", tick[1].split("});", 1)[0])
        self.assertIn("this.hovered = want.address", tick[1].split("});", 1)[0])
        # Before the ☆ shows, a click on the age marks (it would else focus the row).
        age = source.split("const age = r.marked || this.hovered === a.address", 1)[1].split("\n      // Shift", 1)[0]
        self.assertEqual(age.count("toggleMarked(a.address)"), 2)

    def test_a_row_hover_does_not_redraw_by_itself(self):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        handler = source.split("this.hoverWant = { address: a.address", 1)[0].rsplit(".on_hover(", 1)[1]
        rest = source.split("this.hoverWant = { address: a.address", 1)[1].split("})", 1)[0]
        self.assertNotIn("notify", handler + rest)
        self.assertNotIn("refresh", handler + rest)

    def test_a_render_on_unchanged_data_schedules_no_other(self):
        self.assertEqual(self.run_js("(n) => 0"), 1)

    def test_a_render_that_keeps_running_long_redraws_only_a_few_times(self):
        # Every render skips rows (a loaded machine): 1 + REDRAW_TRIES renders in a minute, not 60.
        self.assertEqual(self.run_js("(n) => 5"), 3)

    def test_rows_left_out_once_come_back_with_one_redraw(self):
        self.assertEqual(self.run_js("(n) => (n === 0 ? 5 : 0)"), 2)


@unittest.skipUnless(shutil.which("node"), "node is needed to run the sidebar's teams block")
class TeamTests(unittest.TestCase):
    """Chiefs with their own teams: an agent is in a team only when put there."""

    def run_js(self, body):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        block = source.split("// teams:begin", 1)[1].split("// teams:end", 1)[0].split("\n", 1)[1]
        result = subprocess.run(["node", "-e", block + "\nconsole.log(JSON.stringify((() => {" + body + "})()));"],
                                capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_an_agent_is_named_by_its_hc_name_when_it_has_one(self):
        self.assertEqual(self.run_js('return [agentId("t7", "lf-chief"), agentId("dev/t7", "lf-chief"), agentId("t7", undefined)];'),
                         ["local/lf-chief", "dev/lf-chief", "t7"])

    def test_two_chiefs_in_a_project_each_keep_their_own_team(self):
        out = self.run_js("""
const r = (id, chief = false) => ({ id, a: { address: id }, chief });
const rows = [r("c1", true), r("x"), r("m1"), r("c2", true), r("m2"), r("m3")];
const lay = teamLayout(rows, { m1: "c1", m2: "c2", m3: "c2", gone: "c1" }, (x) => x.chief);
return lay.map((e) => [e.row.id, e.team && e.team.map((m) => m.id)]);""")
        # x is in no team: a plain row, in its place; nobody is assumed to be a chief's.
        self.assertEqual(out, [["c1", ["m1"]], ["x", None], ["c2", ["m2", "m3"]]])

    def test_a_member_whose_chief_is_not_shown_stays_a_plain_row(self):
        out = self.run_js("""
const rows = [{ id: "m1", a: {} }];
return teamLayout(rows, { m1: "c1" }, () => false).map((e) => e.row.id);""")
        self.assertEqual(out, ["m1"])

    def test_joining_leaving_and_unmarking(self):
        out = self.run_js("""
let m = { highlighted: [], team: {} };
m = chiefToggled(m, "local/c1", "t1");
m = chiefToggled(m, "local/c2", "t2");
m = teamJoined(m, "local/c1", ["a", "b", "local/c2", "local/c1"]);
const joined = m.team;
m = teamJoined(m, "local/c2", ["b"]);
const moved = m.team;
m = teamLeft(m, ["a"]);
const left = m.team;
m = chiefToggled(m, "local/c2", "t2");
return { joined, moved, left, after: m };""")
        # A chief never joins a team; one agent is in one team at most.
        self.assertEqual(out["joined"], {"a": "local/c1", "b": "local/c1"})
        self.assertEqual(out["moved"], {"a": "local/c1", "b": "local/c2"})
        self.assertEqual(out["left"], {"b": "local/c2"})
        # Unmarking a chief lets its team go back to their own places.
        self.assertEqual(out["after"], {"highlighted": ["local/c1"], "team": {}})

    def test_a_member_marked_as_chief_leaves_its_team(self):
        out = self.run_js("""
let m = { highlighted: ["c1"], team: { a: "c1" } };
return chiefToggled(m, "a");""")
        self.assertEqual(out, {"highlighted": ["c1", "a"], "team": {}})

    def test_a_chief_marked_by_address_before_is_still_unmarked(self):
        out = self.run_js("""
return chiefToggled({ highlighted: ["t1"], team: { a: "t1" } }, "local/c1", "t1");""")
        self.assertEqual(out, {"highlighted": [], "team": {}})

    def test_a_resumed_agent_keeps_its_mark_and_team(self):
        out = self.run_js("""
return teamRenamed({ highlighted: ["t1"], team: { t5: "t1", t6: "t1" } }, "t5", "t9");""")
        self.assertEqual(out, {"highlighted": ["t1"], "team": {"t9": "t1", "t6": "t1"}})
        out = self.run_js("""
return teamRenamed({ highlighted: ["t1"], team: { t5: "t1" } }, "t1", "t8");""")
        self.assertEqual(out, {"highlighted": ["t8"], "team": {"t5": "t8"}})

    def test_a_reopened_agent_keeps_its_project_and_chief_from_its_labels(self):
        out = self.run_js("""
const L = { "sheprd.fw.project": "Ops", "sheprd.fw.chief": "t38" };
const rows = [
  { id: "placed", labels: L },                                   // the document places it: that wins
  { id: "reopened", labels: L },                                  // a new space, nothing in the document
  { id: "other-pc", labels: { "sheprd.omarchy.project": "Ops" } }, // another computer's keys: ignored
  { id: "gone-project", labels: { ...L, "sheprd.fw.project": "Nope" } },
  { id: "chief-unmarked", labels: { ...L, "sheprd.fw.chief": "t99" } },
];
const base = (r) => (r.id === "placed" ? "LF" : null);
const out = labelPlaces(rows, base, (r) => r.labels, "fw", new Set(["Ops", "LF"]), new Set(["t38"]));
return Object.fromEntries([...out].map(([k, v]) => [k, [v.project, v.chief]]));""")
        self.assertEqual(out, {"placed": ["LF", None], "reopened": ["Ops", "t38"], "chief-unmarked": ["Ops", None]})

    def test_a_new_team_agent_joins_its_teammates_project(self):
        out = self.run_js("""
const rows = [
  { id: "ops-desk", labels: { "sheprd.team": "ops" } },
  { id: "ops-new", labels: { "sheprd.team": "ops" } },
  { id: "lonely", labels: { "sheprd.team": "pros" } },
];
const base = (r) => (r.id === "ops-desk" ? "Outsmartis ops" : null);
const out = labelPlaces(rows, base, (r) => r.labels, "fw", new Set(["Outsmartis ops"]), new Set());
return Object.fromEntries([...out].map(([k, v]) => [k, v.project]));""")
        self.assertEqual(out, {"ops-desk": "Outsmartis ops", "ops-new": "Outsmartis ops"})

    def test_an_agent_moved_to_other_is_not_pulled_back_by_a_teammate(self):
        out = self.run_js("""
const rows = [
  { id: "fin", labels: { "sheprd.team": "ops", "sheprd.fw.project": "Ops", "sheprd.fw.chief": "t38" } },
  { id: "desk", labels: { "sheprd.team": "ops", "sheprd.fw.project": "-" } },
  { id: "new", labels: { "sheprd.team": "ops" } },
];
const out = labelPlaces(rows, () => null, (r) => r.labels, "fw", new Set(["Ops"]), new Set(["t38"]));
return Object.fromEntries([...out].map(([k, v]) => [k, [v.project, v.chief]]));""")
        # desk was moved to Other on purpose; a new teammate takes fin's project and chief.
        self.assertEqual(out, {"fin": ["Ops", "t38"], "desk": [None, None], "new": ["Ops", "t38"]})

    ADOPT_ROWS = """
const L = { "sheprd.fw.project": "Maintenances", "sheprd.fw.chief": "dev/mnt-chief" };
const row = (id, extra = {}) => ({ id, a: { address: extra.address ?? id }, labels: L, ...extra });
const chiefs = new Set(["dev/mnt-chief"]);
const adopt = (rows, team = {}) => labelAdoptions(rows, (r) => r.labels, "fw", chiefs, team).map((j) => [j.id, j.chief, j.drop]);
"""

    def test_a_terminal_labelled_with_a_current_chief_joins_its_team(self):
        # Its space may belong to another project: labelPlaces' base is not asked.
        out = self.run_js(self.ADOPT_ROWS + 'return adopt([row("dev/mnt-tmp-vtm")]);')
        self.assertEqual(out, [["dev/mnt-tmp-vtm", "dev/mnt-chief", None]])

    def test_a_row_already_in_a_team_stays_there(self):
        out = self.run_js(self.ADOPT_ROWS + 'return adopt([row("dev/placed")], { "dev/placed": "dev/lf-chief" });')
        self.assertEqual(out, [])

    def test_a_chief_joins_no_team(self):
        out = self.run_js(self.ADOPT_ROWS + 'return adopt([row("dev/c2", { highlighted: true }), row("dev/mnt-chief")]);')
        self.assertEqual(out, [])

    def test_a_label_naming_no_current_chief_is_ignored(self):
        out = self.run_js(self.ADOPT_ROWS + 'return adopt([row("dev/x", { labels: { "sheprd.fw.chief": "dev/gone" } })]);')
        self.assertEqual(out, [])

    def test_another_computers_chief_label_is_not_read(self):
        out = self.run_js(self.ADOPT_ROWS + 'return [adopt([row("dev/x", { labels: { "sheprd.omarchy.chief": "dev/mnt-chief" } })]), '
                          'labelAdoptions([row("dev/y")], (r) => r.labels, "", chiefs, {})];')
        self.assertEqual(out, [[], []])

    def test_offloaded_and_closed_rows_are_not_adopted(self):
        out = self.run_js(self.ADOPT_ROWS + 'return adopt([row("dev/o", { offloaded: {} }), row("dev/c", { closed: {} })]);')
        self.assertEqual(out, [])

    def test_leave_team_clears_every_computers_chief_label_so_it_is_not_adopted_back(self):
        out = self.run_js(self.ADOPT_ROWS + """
const seen = { ...L, "sheprd.omarchy.chief": "dev/mnt-chief", "sheprd.omarchy.project": "Ops" };
const keys = chiefLabelKeys(seen, "fw");
const pending = Object.fromEntries(keys.map((k) => [k, ""]));
// What the render reads after Leave team: the pending clear over the seen labels.
const after = adopt([row("dev/left", { labels: { ...seen, ...pending } })]);
return { keys, after, fresh: chiefLabelKeys({}, "dev"), unmark: chiefLabelKeys(seen, null, ["dev/mnt-chief"]), other: chiefLabelKeys(seen, null, ["dev/x"]) };""")
        self.assertEqual(sorted(out["keys"]), ["sheprd.fw.chief", "sheprd.omarchy.chief"])
        self.assertEqual(out["after"], [])
        # Not seen yet: this computer's key is cleared anyway.
        self.assertEqual(out["fresh"], ["sheprd.dev.chief"])
        # Unmarking a chief clears only labels naming it.
        self.assertEqual(sorted(out["unmark"]), ["sheprd.fw.chief", "sheprd.omarchy.chief"])
        self.assertEqual(out["other"], [])

    def test_a_row_whose_chief_label_was_cleared_lately_is_held(self):
        # Leave team from the menu popup: the render may not see that popup's pending clear yet.
        out = self.run_js(self.ADOPT_ROWS + 'return labelAdoptions([row("dev/a"), row("dev/b")], (r) => r.labels, "fw", chiefs, {}, (r) => r.id === "dev/a").map((j) => j.id);')
        self.assertEqual(out, ["dev/b"])

    def test_adopting_by_name_drops_the_same_chiefs_entry_by_address(self):
        out = self.run_js(self.ADOPT_ROWS + """
const team = { t9b: "dev/mnt-chief", t9c: "dev/lf-chief" };
const joins = labelAdoptions([row("dev/mnt-tmp-vtm", { address: "t9b" }), row("dev/mnt-tmp-wp", { address: "t9c" })], (r) => r.labels, "fw", chiefs, team);
return { joins: joins.map((j) => [j.id, j.drop]), m: adopted({ highlighted: ["dev/mnt-chief"], team }, joins) };""")
        # wp is in lf-chief's team by its address: it stays there.
        self.assertEqual(out["joins"], [["dev/mnt-tmp-vtm", "t9b"]])
        self.assertEqual(out["m"]["team"], {"t9c": "dev/lf-chief", "dev/mnt-tmp-vtm": "dev/mnt-chief"})

    def test_a_row_in_another_chiefs_team_by_address_is_not_adopted(self):
        out = self.run_js(self.ADOPT_ROWS + 'return adopt([row("dev/mnt-tmp-wp", { address: "t9c" })], { t9c: "dev/lf-chief" });')
        self.assertEqual(out, [])

    def test_the_render_reads_pending_label_sends_over_what_was_seen(self):
        out = self.run_js("""
const seen = new Map([["t1", { "sheprd.fw.chief": "c", "sheprd.fw.project": "P" }]]);
const pending = new Map([["t1", { kv: { "sheprd.fw.chief": "" } }]]);
return [rowLabels({ a: { address: "t1" } }, seen, pending), rowLabels({ a: { address: "t1" }, closed: { rec: { labels: { x: "1" } } } }, seen, pending)];""")
        self.assertEqual(out, [{"sheprd.fw.chief": "", "sheprd.fw.project": "P"}, {"x": "1"}])

    def test_clears_send_every_chief_key_and_hold_the_values_cleared(self):
        out = self.run_js("""
const L = { "sheprd.fw.chief": "c1", "sheprd.om.chief": "c1", "sheprd.fw.project": "P" };
const a = chiefClears([["t1", L], ["t2", {}]], "fw", null, { old: { "sheprd.fw.chief": "c9" } });
const many = {};
for (let i = 0; i < CHIEF_HOLDS_MAX + 5; i++) many["a" + i] = { k: "v" };
const b = chiefClears([["new", { "sheprd.fw.chief": "c1" }]], "fw", null, many);
return { a, size: Object.keys(b.holds).length, newest: Object.keys(b.holds).pop(), oldestKept: Object.keys(b.holds)[0] };""")
        self.assertEqual(out["a"]["sends"], [["t1", {"sheprd.fw.chief": "", "sheprd.om.chief": ""}], ["t2", {"sheprd.fw.chief": ""}]])
        # Nothing to hold for t2: it had no value.
        self.assertEqual(out["a"]["holds"], {"old": {"sheprd.fw.chief": "c9"}, "t1": {"sheprd.fw.chief": "c1", "sheprd.om.chief": "c1"}})
        self.assertEqual((out["size"], out["newest"], out["oldestKept"]), (200, "new", "a6"))

    def test_a_hold_goes_only_once_its_label_is_seen_gone_or_changed(self):
        out = self.run_js("""
const holds = { same: { k: "c" }, gone: { k: "c" }, changed: { k: "c" }, unseen: { k: "c" } };
const seen = { same: { k: "c" }, gone: {}, changed: { k: "d" } };
return [holdsSettled(holds, (a) => seen[a]), holdsSettled({ same: { k: "c" } }, (a) => seen[a])];""")
        # No time limit: a clear that never lands keeps holding.
        self.assertEqual(out, [{"same": {"k": "c"}, "unseen": {"k": "c"}}, None])

    def test_a_hold_holds_only_while_the_label_still_has_the_value_cleared(self):
        out = self.run_js("""
const h = { t1: { k: "c" } };
return [chiefHeld(h, "t1", { k: "c" }, "k"), chiefHeld(h, "t1", { k: "d" }, "k"), chiefHeld(h, "t1", undefined, "k"), chiefHeld(h, "t2", { k: "c" }, "k")];""")
        self.assertEqual(out, [True, False, False, False])

    FAKE_IO = """
const io = (holds = {}) => { const o = { h: holds, sent: [], set: 0 }; o.holds = () => o.h; o.setHolds = (h) => { o.h = h; o.set++; }; o.send = (a, kv) => o.sent.push([a, kv]); return o; };
"""

    def test_apply_clears_sends_and_records_the_holds(self):
        out = self.run_js(self.FAKE_IO + """
const x = io();
applyClears({ entries: [["t1", { "sheprd.fw.chief": "c1" }]], me: "fw", only: null }, x);
return { sent: x.sent, holds: x.h };""")
        self.assertEqual(out, {"sent": [["t1", {"sheprd.fw.chief": ""}]], "holds": {"t1": {"sheprd.fw.chief": "c1"}}})

    def test_unmarking_a_chief_clears_its_team_and_marking_one_clears_its_own_chief(self):
        out = self.run_js("""
const entries = [["t1", { "sheprd.fw.chief": "local/c1" }], ["t2", { "sheprd.om.chief": "t5" }], ["t3", { "sheprd.fw.chief": "local/other" }], ["t5", { "sheprd.fw.chief": "local/c0" }]];
const un = chiefToggleEffects({ highlighted: ["local/c1"], team: { a: "local/c1" } }, "local/c1", "t5", entries, "fw");
const mk = chiefToggleEffects({ highlighted: [], team: { "local/c1": "local/c0" } }, "local/c1", "t5", entries, "fw");
return { un: [un.marks, chiefClears(un.clears.entries, un.clears.me, un.clears.only, {}).sends],
         mk: [mk.marks, chiefClears(mk.clears.entries, mk.clears.me, mk.clears.only, {}).sends] };""")
        self.assertEqual(out["un"], [{"highlighted": [], "team": {}}, [["t1", {"sheprd.fw.chief": ""}], ["t2", {"sheprd.om.chief": ""}]]])
        self.assertEqual(out["mk"], [{"highlighted": ["local/c1"], "team": {}}, [["t5", {"sheprd.fw.chief": ""}]]])

    def test_the_render_step_saves_joins_drops_address_entries_and_respects_holds(self):
        out = self.run_js(self.ADOPT_ROWS + self.FAKE_IO + """
const seen = { t9b: L, t9c: L, t9d: L };
const rows = [row("dev/vtm", { address: "t9b" }), row("dev/wp", { address: "t9c" }), row("dev/pb", { address: "t9d" })];
let saved = null;
// wp's clear was sent but not seen yet; pb's was seen changed earlier: let go.
const x = io({ t9c: { "sheprd.fw.chief": "dev/mnt-chief" }, t9d: { "sheprd.fw.chief": "dev/old" } });
const team = adoptStep({ team: { t9b: "dev/mnt-chief" }, rows, labelsOf: (r) => seen[r.a.address], seenOf: (a) => seen[a], me: "fw", chiefs, io: x,
  save: (change) => { saved = change({ highlighted: ["dev/mnt-chief"], team: { t9b: "dev/mnt-chief" } }); } });
return { team, saved: saved && saved.team, holds: x.h };""")
        self.assertEqual(out["team"], {"dev/vtm": "dev/mnt-chief", "dev/pb": "dev/mnt-chief"})
        self.assertEqual(out["saved"], {"dev/vtm": "dev/mnt-chief", "dev/pb": "dev/mnt-chief"})
        self.assertEqual(out["holds"], {"t9c": {"sheprd.fw.chief": "dev/mnt-chief"}})

    def test_team_layout_reads_each_rows_own_chief(self):
        out = self.run_js("""
const rows = [{ id: "c", chief: null, c: 1 }, { id: "m", chief: "c" }, { id: "x", chief: null }];
return teamLayout(rows, null, (r) => r.c).map((e) => [e.row.id, e.team && e.team.map((x) => x.id)]);""")
        self.assertEqual(out, [["c", ["m"]], ["x", None]])

    def test_moves_and_leaving_a_team_stamp_labels_at_once(self):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        move = source.split("function moveSpace(space, name) {", 1)[1].split("\n}\n", 1)[0]
        # Other is "-": hc drops an empty value, and a missing one lets a teammate pull it back.
        self.assertIn('{ project: name ?? OTHER_LABEL }', move)
        self.assertEqual(source.count("clearChiefLabels(addresses);"), 3)
        self.assertNotIn('{ chief: "" }', source)

    def test_label_keys_are_per_computer(self):
        out = self.run_js('return [labelKey(labelHost("andreconde-framework-laptop13"), "project"), labelHost("My.Host")];')
        self.assertEqual(out, ["sheprd.andreconde-framework-laptop13.project", "my-host"])

    def test_the_menu_says_mark_as_chief(self):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        self.assertIn('chief ? "Unmark chief" : "Mark as chief"', source)
        self.assertNotIn('"Highlight"', source)
        # Marked: a shown chief opens its whole team; folded, only the members
        # in the filter show (a marked one), and being a chief marks nobody.
        self.assertIn("open ? members : filtered ? members.filter((x) => !x.outside) : []", source)
        self.assertIn("if (inView.has(r) || r.highlighted || !chiefsShown.has(r.chief)) continue;", source)
        # The old fold put every other agent of the project under its chiefs.
        self.assertNotIn("g.rows.filter((r) => !r.highlighted)", source)


@unittest.skipUnless(shutil.which("node"), "node is needed to run the sidebar's groups block")
class GroupTests(unittest.TestCase):
    """Each project draws in its own view, again only when what it shows changes."""

    def source(self):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            return handle.read()

    def work(self, want, have, now):
        source = self.source()
        redraw = source.split("// redraw:begin", 1)[1].split("// redraw:end", 1)[0].split("\n", 1)[1]
        groups = source.split("// groups:begin", 1)[1].split("// groups:end", 1)[0].split("\n", 1)[1]
        script = redraw + groups + f"""
const have = new Map(Object.entries({json.dumps(have)}));
console.log(JSON.stringify(groupWork(new Map(Object.entries({json.dumps(want)})), have, {now})));"""
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_only_a_changed_group_draws_again(self):
        have = {"p:A": {"sig": "a1", "redraw": None}, "p:B": {"sig": "b1", "redraw": None}}
        self.assertEqual(self.work({"p:A": "a1", "p:B": "b2"}, have, 1000), {"create": [], "redraw": ["p:B"], "release": []})
        self.assertEqual(self.work({"p:A": "a1", "p:B": "b1"}, have, 1000), {"create": [], "redraw": [], "release": []})

    def test_a_new_group_is_made_and_a_gone_one_released(self):
        have = {"p:A": {"sig": "a1", "redraw": None}}
        self.assertEqual(self.work({"p:B": "b1"}, have, 1000), {"create": ["p:B"], "redraw": [], "release": ["p:A"]})

    def test_a_group_that_left_rows_out_draws_again_a_few_times(self):
        left = {"left": 3, "tries": 0, "at": 0}
        self.assertEqual(self.work({"p:A": "a1"}, {"p:A": {"sig": "a1", "redraw": left}}, 1000)["redraw"], [])
        self.assertEqual(self.work({"p:A": "a1"}, {"p:A": {"sig": "a1", "redraw": left}}, 3000)["redraw"], ["p:A"])
        spent = {"left": 3, "tries": 2, "at": 0}
        self.assertEqual(self.work({"p:A": "a1"}, {"p:A": {"sig": "a1", "redraw": spent}}, 9000)["redraw"], [])

    def test_the_list_mounts_each_groups_view(self):
        source = self.source()
        self.assertIn("this.groups.get(groupKey(g))?.entity ?? this.dropTarget(", source)
        self.assertIn("cx.timer.every(GROUP_TICK_MS, (cx) => this.syncGroups(cx))", source.split("export default class SheprdSidebar", 1)[1].split("\n  render(", 1)[0])

    def test_groups_are_released_only_after_a_finished_render(self):
        # A render the host cuts keeps the old frame and its groups mounted.
        source = self.source()
        render = source.split("export default class SheprdSidebar", 1)[1].split("\n  render(", 1)[1]
        tail = render.split("const out = v_flex()", 1)[1]
        self.assertIn("this.groupDraw = groupDraw;\n    this.groupSigs = sigs;\n    return out;", tail)
        self.assertEqual(render.count("this.groupSigs = sigs"), 2)
        self.assertEqual(render.count("this.groupDraw = groupDraw"), 2)
        self.assertIn("if (this.groups.size === 0) {\n      this.groupDraw = groupDraw;\n      this.groupSigs = sigs;", render)

    def test_group_handlers_read_the_view_when_they_run(self):
        # A group's handlers come from the render that last drew it: a fold
        # that used that render's view would undo a newer fold of another project.
        source = self.source()
        fold = source.split("const fold = (g) => {", 1)[1].split("\n    };", 1)[0]
        self.assertNotIn("v.projects", fold)
        self.assertNotIn("v.other_collapsed", fold)
        self.assertIn("view().projects.map(", fold)


@unittest.skipUnless(shutil.which("node"), "node is needed to run the sidebar's projectOf block")
class ProjectOfTests(unittest.TestCase):
    """A space's project: by ref first (any project), then by machine/name, then match words."""

    def project_of(self, projects, space):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        block = source[source.index("const spaceKey ="):source.index("// A space Herdr recreates")]
        script = block + f"\nconst ps = {json.dumps(projects)};\nconsole.log(JSON.stringify(projectOf({json.dumps(space)}, ps)?.name ?? null));"
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_a_ref_wins_over_an_earlier_projects_name_key(self):
        projects = [{"name": "A", "members": ["local/api"]}, {"name": "B", "members": ["local/api#sp1"]}]
        self.assertEqual(self.project_of(projects, {"id": "sp1", "name": "api", "machine": None}), "B")
        self.assertEqual(self.project_of(projects, {"id": "sp2", "name": "API", "machine": None}), "A")

    def test_match_words_then_nothing(self):
        projects = [{"name": "LF", "members": [], "match": ["lf-seguros"]}]
        self.assertEqual(self.project_of(projects, {"id": None, "name": "", "machine": "dev", "folder": "/root/Projects/LF-Seguros-Web"}), "LF")
        self.assertIsNone(self.project_of(projects, {"id": "x", "name": "other", "machine": None, "folder": "/tmp"}))
        self.assertIsNone(self.project_of(projects, None))


@unittest.skipUnless(shutil.which("node"), "node is needed to run the sidebar's closedAgents block")
class ClosedInPlaceTests(unittest.TestCase):
    """Closed agents become rows where they were: an id of their own, their space only while it lives."""

    def closed_agents(self, crows, taken):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        ghost = next(line for line in source.splitlines() if line.startswith("const ghostAddress ="))
        block = source[source.index("function closedAgents("):source.index("function busyOffload(")]
        script = (ghost + "\n" + block + f"\nconsole.log(JSON.stringify(closedAgents({json.dumps(crows)}, new Set({json.dumps(taken)})).map(a => [a.address, a.space, a.closed.project])));")
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def row(self, terminal, born, machine="local", alive=True, project="P"):
        rec = {"key": f"{terminal}@{born}", "terminal": terminal, "born": born, "labels": {"herdr.space": "sp1", "herdr.tab": "tb1"}}
        return {"machine": machine, "rec": rec, "project": project, "spaceName": "api", "spaceAlive": alive}

    def test_its_old_address_while_free_else_address_and_born(self):
        # Newest first: the agent that closed last keeps the plain address.
        got = self.closed_agents([self.row("t1", 5), self.row("t1", 9), self.row("t2", 3)], ["t2"])
        self.assertEqual([a[0] for a in got], ["t1", "t1#5", "t2#3"])

    def keep_unseen(self, old, order):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        block = source[source.index("function keepUnseen("):source.index("function busyOffload(")]
        result = subprocess.run(["node", "-e", block + f"\nconsole.log(JSON.stringify(keepUnseen({json.dumps(old)}, {json.dumps(order)})));"],
                                capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_a_drag_keeps_the_entries_it_could_not_see(self):
        # t2 was hidden (closed rows off): it stays after t1, where it was; t9#4 stand-ins are dropped.
        self.assertEqual(self.keep_unseen(["t1", "t2", "t3", "t9#4"], ["t3", "t1"]), ["t3", "t1", "t2"])
        self.assertEqual(self.keep_unseen(["t2", "t1"], ["t1", "t5#2"]), ["t2", "t1"])

    def test_a_remote_agent_keeps_its_machine_and_a_dead_space_leaves_only_its_project(self):
        got = self.closed_agents([self.row("t4", 1, machine="dev"), self.row("t5", 2, alive=False, project="LF")], [])
        self.assertEqual(sorted(got), [["dev/t4", "dev/sp1", "P"], ["t5", None, "LF"]])


@unittest.skipUnless(shutil.which("node"), "node is needed to run the sidebar's filter block")
class SidebarFilterTests(unittest.TestCase):
    """Closed agents show only in All; offloaded ones in All and, when marked, in Marked."""

    def shows(self, row):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        block = source.split("// filter:begin", 1)[1].split("// filter:end", 1)[0].split("\n", 1)[1]
        script = block + f"\nconst r = {json.dumps(row)};\nconsole.log(JSON.stringify(['all','marked','needs-you','working'].filter(f => inFilter(r, f))));"
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_a_closed_agent_shows_only_in_all_even_when_marked_or_highlighted(self):
        closed = {"a": {"status": "closed"}, "closed": {}, "marked": True, "highlighted": True, "needs": False}
        self.assertEqual(self.shows(closed), ["all"])
        self.assertEqual(self.shows({**closed, "needs": True, "held": True}), ["all"])

    def test_an_offloaded_agent_shows_in_all_and_in_marked_when_marked(self):
        off = {"a": {"status": "offloaded"}, "offloaded": {}, "marked": True, "needs": False}
        self.assertEqual(self.shows(off), ["all", "marked"])
        self.assertEqual(self.shows({**off, "marked": False}), ["all"])

    def test_a_live_agent_follows_each_filter(self):
        self.assertEqual(self.shows({"a": {"status": "working"}, "marked": True, "needs": False}), ["all", "marked", "working"])


@unittest.skipUnless(shutil.which("node"), "node is needed to run the sidebar's relink block")
class RelinkTests(unittest.TestCase):
    """A space Herdr recreated takes over its dead ref, only when one project holds that name."""

    def run_js(self, view, live, ready=("local",)):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        block = source.split("// relink:begin", 1)[1].split("// relink:end", 1)[0].split("\n", 1)[1]
        script = ("const spaces = () => [];\n" + block
                  + f"\nconsole.log(JSON.stringify(relinked({json.dumps(view)}, {json.dumps(live)}, new Set({json.dumps(list(ready))}))));")
        result = subprocess.run(["node", "-e", script], capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def js(self, expr):
        with open(os.path.join(HERE, "..", "mods", "sheprd-sidebar", "main.js")) as handle:
            source = handle.read()
        block = source.split("// relink:begin", 1)[1].split("// relink:end", 1)[0].split("\n", 1)[1]
        result = subprocess.run(["node", "-e", "const spaces = () => [];\n" + block + f"\nconsole.log(JSON.stringify({expr}));"],
                                capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_a_recreated_space_follows_its_agent_even_when_its_name_is_ambiguous(self):
        # mnt-chief's space "Projects" got a new id; dead "Projects" refs sit in two projects,
        # so the name rule gives up, but its agent was placed by hand in Maintenances.
        view = {"projects": [
            {"name": "Cockpit", "members": ["dev/Projects#dev/spA"]},
            {"name": "Prospecting", "members": ["dev/Projects#dev/spB"], "match": ["projects"]},
            {"name": "Maintenances", "members": ["dev/Projects#dev/spOLD"], "agents": ["dev/mnt-chief"]}], "hidden": []}
        live = [{"id": "dev/spNEW", "name": "Projects", "machine": "dev"}]
        got = self.js(f"relinked({json.dumps(view)}, {json.dumps(live)}, new Set(['dev']), new Map([['dev/spNEW', ['dev/mnt-chief']]]))")
        self.assertEqual(got["projects"][2]["members"], ["dev/Projects#dev/spNEW"])
        self.assertEqual(got["projects"][0]["members"], ["dev/Projects#dev/spA"])
        # Without its agent's name it stays put (ambiguous): nothing moves.
        self.assertIsNone(self.js(f"relinked({json.dumps(view)}, {json.dumps(live)}, new Set(['dev']))"))

    def test_a_space_already_placed_by_ref_is_left_alone(self):
        view = {"projects": [{"name": "A", "members": ["dev/x#dev/sp1"]}, {"name": "B", "members": [], "agents": ["dev/a1"]}], "hidden": []}
        live = [{"id": "dev/sp1", "name": "x", "machine": "dev"}]
        self.assertIsNone(self.js(f"relinked({json.dumps(view)}, {json.dumps(live)}, new Set(['dev']), new Map([['dev/sp1', ['dev/a1']]]))"))

    def test_a_live_space_that_was_never_recreated_is_not_pulled_by_an_agent_name(self):
        # infra's tab now runs in the Bluehost space, which B holds by name: no dead ref in A, no move.
        view = {"projects": [{"name": "A", "members": [], "agents": ["dev/infra"]},
                             {"name": "B", "members": ["dev/Bluehost"]}], "hidden": []}
        live = [{"id": "dev/sp5", "name": "Bluehost", "machine": "dev"}]
        got = self.js(f"relinked({json.dumps(view)}, {json.dumps(live)}, new Set(['dev']), new Map([['dev/sp5', ['dev/infra']]]))")
        self.assertEqual(got["projects"][0]["members"], [])  # not pulled into A
        self.assertEqual(got["projects"][1]["members"], ["dev/Bluehost#dev/sp5"])  # B's name key became its ref

    def test_two_projects_with_one_name_take_a_move_once(self):
        space = {"id": "dev/sp1", "name": "x", "machine": "dev"}
        projects = [{"name": "PAT", "members": []}, {"name": "PAT", "members": []}]
        got = self.js(f"placed({json.dumps(projects)}, {json.dumps(space)}, 'PAT', ['dev/a1'], {{ids: new Set(['dev/sp1']), ready: new Set(['dev'])}})")
        self.assertEqual(got[0]["members"], ["dev/x#dev/sp1"])
        self.assertEqual(got[0]["agents"], ["dev/a1"])
        self.assertEqual(got[1]["members"], [])
        self.assertNotIn("dev/a1", got[1].get("agents", []))

    def test_a_move_takes_its_agents_and_is_not_pulled_back(self):
        space = {"id": "dev/sp1", "name": "Projects", "machine": "dev"}
        projects = [{"name": "Prospecting", "members": ["dev/Projects#dev/sp1", "dev/Projects#dev/spDEAD"], "agents": ["dev/mnt-chief"]},
                    {"name": "Maintenances", "members": []}]
        live = "{ids: new Set(['dev/sp1']), ready: new Set(['dev'])}"
        got = self.js(f"placed({json.dumps(projects)}, {json.dumps(space)}, 'Maintenances', ['dev/mnt-chief'], {live})")
        self.assertEqual(got[0]["members"], [])  # its dead twin went too: it would pull it back
        self.assertEqual(got[0]["agents"], [])
        self.assertEqual(got[1], {"name": "Maintenances", "members": ["dev/Projects#dev/sp1"], "agents": ["dev/mnt-chief"]})
        # Moved to Other: out of every project, its agents with it; the relink then leaves it there.
        other = self.js(f"placed({json.dumps(projects)}, {json.dumps(space)}, null, ['dev/mnt-chief'], {live})")
        self.assertEqual(other[0]["members"], [])
        view = {"projects": other + [{"name": "Maintenances", "members": []}], "hidden": []}
        self.assertIsNone(self.js(f"relinked({json.dumps(view)}, [{json.dumps(space)}], new Set(['dev']), new Map([['dev/sp1', ['dev/mnt-chief']]]))"))

    def test_a_recreated_space_goes_back_to_the_one_project_that_had_it(self):
        view = {"projects": [{"name": "Infra", "members": ["local/Bluehost#spOLD", "local/~#spX"]},
                             {"name": "Cockpit", "members": ["local/~#spY"]}], "hidden": []}
        live = [{"id": "spNEW", "name": "Bluehost", "machine": None}, {"id": "spH", "name": "~", "machine": None}]
        out = self.run_js(view, live)
        self.assertEqual(out["projects"][0]["members"], ["local/Bluehost#spNEW", "local/~#spX"])
        self.assertEqual(out["projects"][1]["members"], ["local/~#spY"])  # ~ is in two projects: left alone

    def test_nothing_moves_for_a_held_space_or_a_machine_whose_spaces_are_not_known(self):
        view = {"projects": [{"name": "LF", "members": ["dev/lf#dev/spOLD", "local/A#spA"]}], "hidden": []}
        self.assertIsNone(self.run_js(view, [{"id": "dev/spNEW", "name": "lf", "machine": "dev"}], ready=("local",)))
        self.assertIsNone(self.run_js(view, [{"id": "spA", "name": "A", "machine": None}, {"id": "spB", "name": "A", "machine": None}]))

    def test_a_renamed_space_keeps_its_project(self):
        # A space's name follows its folder: "~" when it was placed, "Bank" now. Same id, same project.
        view = {"projects": [{"name": "Ops", "members": ["local/~#sp1"]}, {"name": "Personal", "members": ["local/Bank"]}], "hidden": []}
        space = {"id": "sp1", "name": "Bank", "machine": None}
        self.assertEqual(self.js(f"projectOf({json.dumps(space)}, {json.dumps(view['projects'])}).name"), "Ops")
        self.assertIsNone(self.run_js(view, [space]))
        # A move drops every ref to it, whatever name it was saved with.
        projects = [{"name": "A", "members": ["local/~#sp1", "local/2026#sp1"]}, {"name": "B", "members": ["local/Bank#sp1"]}]
        got = self.js(f"placed({json.dumps(projects)}, {json.dumps(space)}, 'B', [], {{ids: new Set(['sp1']), ready: new Set(['local'])}})")
        self.assertEqual(got[0]["members"], [])
        self.assertEqual(got[1]["members"], ["local/Bank#sp1"])
        # Hidden by ref stays hidden after a rename.
        self.assertTrue(self.js(f"isHiddenSpace({json.dumps(space)}, ['local/~#sp1'])"))

    def test_a_space_held_by_an_old_name_key_gets_a_ref(self):
        view = {"projects": [{"name": "Personal", "members": ["local/Workout"]}, {"name": "X", "members": ["local/Scratch"]}],
                "hidden": ["local/Scratch"]}
        live = [{"id": "sp1", "name": "Workout", "machine": None}, {"id": "sp2", "name": "Scratch", "machine": None}]
        out = self.run_js(view, live)
        self.assertEqual(out["projects"][0]["members"], ["local/Workout#sp1"])  # the key became its ref
        self.assertEqual(out["hidden"], ["local/Scratch#sp2"])  # hidden asked first
        self.assertIsNone(self.run_js(out, live))  # once, then nothing grows
        # A key two live spaces share stays a name key.
        twins = [{"id": "sp1", "name": "Projects", "machine": None}, {"id": "sp3", "name": "Projects", "machine": None}]
        self.assertIsNone(self.run_js({"projects": [{"name": "P", "members": ["local/Projects"]}], "hidden": []}, twins))
        # Not before its machine's spaces are all known: a twin may still be loading.
        self.assertIsNone(self.run_js(view, live, ready=()))
        renamed = [{"id": "sp1", "name": "Projects", "machine": None}]
        self.assertEqual(self.js(f"projectOf({json.dumps(renamed[0])}, {json.dumps(out['projects'])}).name"), "Personal")
        self.assertIsNone(self.js("refId('local/C#')"))

    def test_a_ref_is_its_machine_and_id(self):
        self.assertTrue(self.js("isRef('local/a#b#sp1', {id: 'sp1', name: 'x', machine: null})"))
        self.assertFalse(self.js("isRef('dev/x#sp1', {id: 'sp1', name: 'x', machine: null})"))
        self.assertFalse(self.js("isRef('local/x', {id: 'sp1', name: 'x', machine: null})"))
        self.assertEqual(self.js("projectOf({id: 'dev/sp9', name: 'Projects', machine: 'dev'}, [{name: 'A', members: ['dev/Projects#dev/sp1']}, {name: 'B', members: ['dev/Other#dev/sp9']}]).name"), "B")

    def test_a_new_space_follows_its_agent_even_without_a_dead_ref(self):
        # pros-magnet was relaunched in a new "Projects" space; Prospecting remembers it but holds no dead ref.
        view = {"projects": [{"name": "Cockpit", "members": ["dev/Projects#dev/spA"]},
                             {"name": "Prospecting", "members": [], "agents": ["dev/pros-magnet"]}], "hidden": []}
        live = [{"id": "dev/spNEW", "name": "Projects", "machine": "dev"}]
        got = self.js(f"relinked({json.dumps(view)}, {json.dumps(live)}, new Set(['dev']), new Map([['dev/spNEW', ['dev/pros-magnet']]]))")
        self.assertEqual(got["projects"][1]["members"], ["dev/Projects#dev/spNEW"])
        self.assertEqual(got["projects"][0]["members"], ["dev/Projects#dev/spA"])
        # Hidden or held spaces are not pulled.
        hid = dict(view, hidden=["dev/Projects#dev/spNEW"])
        self.assertIsNone(self.js(f"relinked({json.dumps(hid)}, {json.dumps(live)}, new Set(['dev']), new Map([['dev/spNEW', ['dev/pros-magnet']]]))"))

    def test_agents_are_remembered_where_their_space_was_put(self):
        projects = [{"name": "P", "members": ["dev/Projects#dev/sp1", "dev/Old"]},
                    {"name": "Q", "members": [], "agents": ["dev/a1", "dev/gone"]},
                    {"name": "M", "members": [], "match": ["scratch"]}]
        live = [{"id": "dev/sp1", "name": "Renamed", "machine": "dev"}, {"id": "dev/sp2", "name": "Old", "machine": "dev"},
                {"id": "dev/sp3", "name": "scratch", "machine": "dev"}]
        keys = "new Map([['dev/sp1', ['dev/a1']], ['dev/sp2', ['dev/a2']], ['dev/sp3', ['dev/a3']]])"
        got = self.js(f"remembered({json.dumps(projects)}, {json.dumps(live)}, {keys})")
        self.assertEqual(got[0]["agents"], ["dev/a1", "dev/a2"])  # by ref (renamed) and by name key
        self.assertEqual(got[1]["agents"], ["dev/gone"])  # one not running stays where it was
        self.assertNotIn("agents", got[2])  # match words are not a placement
        self.assertIsNone(self.js(f"remembered({json.dumps(got)}, {json.dumps(live)}, {keys})"))
        # One name in two placed spaces of different projects: left where it was.
        torn = "new Map([['dev/sp1', ['dev/x']], ['dev/sp2', []]])"
        two = [{"name": "P", "members": ["dev/a#dev/sp1"]}, {"name": "Q", "members": ["dev/b#dev/sp2"], "agents": ["dev/x"]}]
        # Q's space comes first: without the tie rule the last one (P) would take dev/x.
        live2 = [{"id": "dev/sp2", "name": "b", "machine": "dev"}, {"id": "dev/sp1", "name": "a", "machine": "dev"}]
        self.assertIsNone(self.js(f"remembered({json.dumps(two)}, {json.dumps(live2)}, new Map([['dev/sp1', ['dev/x']], ['dev/sp2', ['dev/x']]]))"))

    def test_a_hidden_space_stays_hidden_after_a_restart(self):
        view = {"projects": [], "hidden": ["local/Scratch#spOLD"]}
        out = self.run_js(view, [{"id": "spNEW", "name": "Scratch", "machine": None}])
        self.assertEqual(out["hidden"], ["local/Scratch#spNEW"])


class ForAppTests(unittest.TestCase):
    """`cards json --app`: only the cards the app shows."""

    def stamp(self, days):
        return (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)).isoformat()

    def card(self, terminal, n, days=0, **extra):
        return {"id": f"C-{n}", "terminal": terminal, "updated_at": self.stamp(days), "questions": [], "decisions": [], **extra}

    def test_open_cards_of_running_agents_recent_ones_and_waiting_questions_stay(self):
        q_open = {"n": 1, "state": "open"}
        cards = {
            "keep-running": self.card("t1", 1, days=2),
            "drop-stale": self.card("t1", 2, days=4),
            "drop-finished": self.card("t1", 3, days=2, status="Done"),
            "keep-just-finished": self.card("t1", 4, days=0.5, done=True),
            "drop-dismissed": self.card("t1", 5, days=0, dismissed=True),
            "drop-dead-agent": self.card("t9", 6, days=2),
            "keep-recent-dead-agent": self.card("t9", 7, days=0.2),
            "keep-waiting": self.card("t9", 8, days=20, questions=[q_open]),
        }
        out = cards_mod().for_app({"cards": cards, "inbox": {}, "docs": {"t1": {"seq": 1}}}, {"t1"})
        self.assertEqual(set(out["cards"]), {"keep-running", "keep-just-finished", "keep-recent-dead-agent", "keep-waiting"})
        self.assertEqual(out["docs"], {"t1": {"seq": 1}})

    def test_at_most_the_latest_cards_per_agent_plus_waiting_and_old_answers_trimmed(self):
        many = {f"k{i}": self.card("t1", i, days=i / 100) for i in range(40)}
        many["w"] = self.card("t1", 99, days=2.5, questions=[{"n": 1, "state": "open"}] + [{"n": i, "state": "sent"} for i in range(2, 9)],
                              decisions=list(range(30)))
        out = cards_mod().for_app({"cards": many}, {"t1"})["cards"]
        self.assertEqual(len(out), cards.APP_PER_AGENT + 1)
        self.assertIn("k0", out)
        self.assertNotIn("k39", out)
        self.assertEqual(len(out["w"]["questions"]), 1 + cards.APP_RESOLVED_KEPT)
        self.assertEqual(out["w"]["decisions"], list(range(25, 30)))


def cards_mod():
    return cards


@unittest.skipUnless(shutil.which("node"), "node is needed")
class AppPollTests(unittest.TestCase):
    def test_both_mods_ask_for_the_app_view_and_skip_unchanged_cards(self):
        for mod in ("sheprd-sidebar", "sheprd-panel"):
            with open(os.path.join(HERE, "..", "mods", mod, "main.js")) as handle:
                js = handle.read()
            self.assertIn('runCards(["json", "--app"], machine)', js)
            self.assertIn("r.stdout === lastRaw.get(name) ? SAME", js)
            self.assertNotIn('runCards(["json"], m.name)', js)

if __name__ == "__main__":
    unittest.main()
