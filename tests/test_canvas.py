"""Canvas lists, due dates, and priorities.

The SQL tests run the schema and endpoint SQL from the C# source, like test_data_integrity. The API tests run the real
server and serve it a Canvas-style calendar feed from a local web server (plain http is accepted only from this
computer). Run: python3 -m unittest discover -s tests"""

from datetime import datetime, timedelta, timezone
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import sqlite3
import threading
import unittest
import zipfile

from server import ApiError, Server, build
from sql_app import PROGRAM, SqlApp, execute, raw_sql

VISIBLE_ITEM = raw_sql(PROGRAM.split("internal const string VisibleItem = ", 1)[1])[0]


class CanvasSqlTests(unittest.TestCase):
    def setUp(self):
        self.app = SqlApp()
        self.addCleanup(self.app.close)
        self.list = self.app.new_list("Canvas")
        self.app.connection.execute(
            "INSERT INTO canvas_lists (list_id, feed_key, sync_hours) VALUES (?, 'key', 6)", (self.list,))

    def link(self, uid, course="BIO 201", canvas_uid=None):
        self.app.connection.execute("""
            INSERT INTO canvas_assignments (list_id, canvas_uid, universal_id, course, title, description, canvas_due_at, synced_due_at, url)
            VALUES (?, ?, ?, ?, 'task', '', '2026-12-16T04:59:00.0000000Z', '2026-12-16T04:59:00.0000000Z', '')
        """, (self.list, canvas_uid or f"event-assignment-{uid}", uid, course))

    def visible(self):
        return [row[0] for row in self.app.connection.execute(
            f"SELECT i.universal_id FROM items i WHERE i.list_id = ? AND {VISIBLE_ITEM} ORDER BY i.universal_id", (self.list,))]

    def test_new_tasks_have_no_due_date_or_priority(self):
        uid = self.app.create(self.list)
        self.assertIsNone(self.app.item(uid)["due_at"])
        self.assertEqual(self.app.item(uid)["priority"], 0)
        with self.assertRaises(sqlite3.IntegrityError):
            self.app.connection.execute("UPDATE items SET priority = 4 WHERE universal_id = ?", (uid,))

    def test_moving_keeps_due_date_and_priority_and_ends_the_canvas_link(self):
        other = self.app.new_list("Other")
        uid = self.app.create(self.list)
        self.app.connection.execute("UPDATE items SET due_at = '2026-12-16T04:59:00.0000000Z', priority = 3 WHERE universal_id = ?", (uid,))
        self.link(uid)
        self.app.move(uid, other)
        moved = self.app.item(uid)
        self.assertEqual((moved["list_id"], moved["due_at"], moved["priority"]), (other, "2026-12-16T04:59:00.0000000Z", 3))
        # The link stays (so a sync never adds the assignment again) but no longer points at the moved task.
        self.assertIsNone(self.app.connection.execute("SELECT universal_id FROM canvas_assignments").fetchone()[0])
        self.app.assert_integrity()

    def test_deleting_a_task_or_the_list_cleans_up_canvas_rows(self):
        uid = self.app.create(self.list)
        self.link(uid)
        self.app.delete(uid)
        self.assertIsNone(self.app.connection.execute("SELECT universal_id FROM canvas_assignments").fetchone()[0])
        self.app.new_list("Keep")
        self.app.delete_list(self.list)
        for table in ["canvas_lists", "canvas_skipped_courses", "canvas_assignments"]:
            self.assertEqual(self.app.connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 0, table)

    def test_left_out_courses_hide_only_their_tasks(self):
        kept, hidden, own = self.app.create(self.list), self.app.create(self.list), self.app.create(self.list)
        self.link(kept, "BIO 201")
        self.link(hidden, "MATH 105")
        self.app.connection.execute("INSERT INTO canvas_skipped_courses (list_id, course) VALUES (?, 'MATH 105')", (self.list,))
        self.assertEqual(self.visible(), [kept, own])
        self.app.connection.execute("DELETE FROM canvas_skipped_courses")
        self.assertEqual(self.visible(), [kept, hidden, own])

    def test_restore_brings_back_canvas_settings_and_links(self):
        uid = self.app.create(self.list)
        self.link(uid)
        backup = self.app.backup()
        self.app.delete(uid)
        self.app.restore(backup)
        self.assertEqual(self.app.connection.execute("SELECT universal_id FROM canvas_assignments").fetchone()[0], uid)
        self.app.assert_integrity()


def upgrade_sql():
    return raw_sql(PROGRAM.split("static void UpgradeSchema(", 1)[1])[0]


class SchemaUpgradeTests(unittest.TestCase):
    def test_version_1_database_keeps_its_tasks(self):
        connection = sqlite3.connect(":memory:", isolation_level=None)
        initialize = PROGRAM.split("static void InitializeDatabase(", 1)[1]
        execute(connection, raw_sql(initialize)[0])
        connection.execute("INSERT INTO lists (name, created_at) VALUES ('Old', '2026-01-01T00:00:00Z')")
        connection.execute("""
            INSERT INTO items (universal_id, list_id, display_id, title, status, created_at) VALUES (1, 1, '1', 'old task', 'Open', '2026-01-01T00:00:00Z')
        """)
        execute(connection, upgrade_sql())
        row = connection.execute("SELECT title, due_at, priority FROM items").fetchone()
        self.assertEqual(row, ("old task", None, 0))


FEED_HEADER = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Instructure//Canvas//EN\r\n"


def ics_time(value):
    return value.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def event(uid, summary, due, description="", folded=False):
    lines = ["BEGIN:VEVENT", f"UID:{uid}", f"DTSTART:{ics_time(due)}", f"DTEND:{ics_time(due)}", f"SUMMARY:{summary}"]
    if description:
        lines.append("DESCRIPTION:" + ("Read chapter 4\\, then \r\n answer the questions" if folded else description))
    lines += [f"URL;VALUE=URI:https://school.instructure.com/courses/1/assignments/{uid.rsplit('-', 1)[1]}", "END:VEVENT"]
    return "\r\n".join(lines) + "\r\n"


class Feed(http.server.BaseHTTPRequestHandler):
    """Serves the test's current feed text at any path."""
    text = ""

    def do_GET(self):
        body = type(self).text.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/calendar; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class CanvasApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        build()
        cls.http = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Feed)
        threading.Thread(target=cls.http.serve_forever, daemon=True).start()
        cls.feed_url = f"http://127.0.0.1:{cls.http.server_address[1]}/feeds/calendars/user_secretTOKEN.ics"

    @classmethod
    def tearDownClass(cls):
        cls.http.shutdown()
        cls.http.server_close()

    def setUp(self):
        self.server = Server()
        self.addCleanup(self.server.stop)
        self.api = self.server.logged_in_client()
        self.now = datetime.now(timezone.utc).replace(microsecond=0)
        # BIO 201 is current, with one assignment left at last year's date; MATH 105 ended months ago.
        self.essay_due = self.now + timedelta(days=3)
        self.events = {
            "lab": event("event-assignment-101", "Lab report 9 [BIO 201]", self.now + timedelta(days=1), "Read chapter 4", folded=True),
            "quiz": event("event-assignment-102", "Final review quiz [BIO 201]", self.now + timedelta(days=5)),
            "essay": event("event-assignment-103", "Reflection essay [BIO 201]", self.essay_due - timedelta(days=364)),
            "math": event("event-assignment-201", "Homework 12 [MATH 105]", self.now - timedelta(days=230)),
            "meeting": event("event-calendar-event-301", "Office hours [BIO 201]", self.now + timedelta(days=2)),
        }
        self.publish()
        self.list_id = self.api.post("/api/lists", {"name": "Canvas", "description": ""})["id"]

    def publish(self):
        Feed.text = FEED_HEADER + "".join(self.events.values()) + "END:VCALENDAR\r\n"

    def tasks(self):
        return {task["title"]: task for task in self.api.get(f"/api/lists/{self.list_id}/tasks")}

    def enable(self, **settings):
        body = {"feedUrl": self.feed_url, "syncHours": 6, "termStart": "", "skippedCourses": [], **settings}
        return self.api.put(f"/api/lists/{self.list_id}/canvas", body)

    def sync(self):
        return self.api.post(f"/api/lists/{self.list_id}/canvas/sync")

    def test_courses_come_from_the_feed_with_their_latest_dates(self):
        courses = self.api.post("/api/canvas/courses", {"feedUrl": self.feed_url})["courses"]
        self.assertEqual([(course["name"], course["assignments"]) for course in courses], [("BIO 201", 3), ("MATH 105", 1)])

    def test_sync_adds_assignments_and_moves_last_years_date_forward(self):
        reply = self.enable()
        self.assertEqual(reply["sync"], {"assignments": 4, "added": 4, "updated": 0})
        tasks = self.tasks()
        self.assertEqual(set(tasks), {"Lab report 9", "Final review quiz", "Reflection essay", "Homework 12"})
        self.assertEqual(tasks["Lab report 9"]["description"], "Read chapter 4, then answer the questions")
        self.assertEqual(tasks["Lab report 9"]["canvas"]["course"], "BIO 201")
        self.assertEqual(tasks["Lab report 9"]["priority"], 0)
        essay = tasks["Reflection essay"]
        due = datetime.fromisoformat(essay["dueAt"])
        self.assertEqual(due, self.essay_due)
        self.assertEqual(due.weekday(), datetime.fromisoformat(essay["canvas"]["canvasDueAt"]).weekday())
        self.assertNotEqual(essay["canvas"]["canvasDueAt"], essay["canvas"]["syncedDueAt"])
        # A whole course from an earlier term is not "copied": its dates stay as they are.
        self.assertEqual(tasks["Homework 12"]["dueAt"], tasks["Homework 12"]["canvas"]["canvasDueAt"])

    def test_term_start_moves_a_whole_copied_course(self):
        self.enable(termStart=(self.now - timedelta(days=30)).date().isoformat())
        homework = self.tasks()["Homework 12"]
        self.assertGreater(datetime.fromisoformat(homework["dueAt"]), self.now - timedelta(days=30))

    def test_feed_url_stays_out_of_the_api_and_backups(self):
        self.enable()
        lists = self.api.get("/api/lists")
        canvas = next(item for item in lists if item["id"] == self.list_id)["canvas"]
        self.assertEqual((canvas["hasFeedUrl"], canvas["syncHours"], canvas["lastError"]), (True, 6, None))
        self.assertNotIn("secretTOKEN", json.dumps(lists))
        feeds = self.server.data_dir / "canvas-feeds.json"
        self.assertIn("secretTOKEN", feeds.read_text())
        if os.name != "nt":
            self.assertEqual(feeds.stat().st_mode & 0o777, 0o600)
        backup = self.api.download("/api/backup")
        with zipfile.ZipFile(io.BytesIO(backup)) as archive:
            self.assertNotIn(b"secretTOKEN", archive.read("tasklist.db"))
        logs = (Path(self.server.data_root.name) / "logs" / "console.log").read_text()
        self.assertNotIn("secretTOKEN", logs)

    def test_syncs_follow_canvas_but_keep_what_the_user_changed(self):
        self.enable()
        tasks = self.tasks()
        lab, quiz = tasks["Lab report 9"], tasks["Final review quiz"]
        mine = "2030-01-01T12:00:00.0000000+00:00"
        self.api.patch(f"/api/lists/{self.list_id}/items/{lab['displayId']}", {"title": "Lab 9 (group)", "dueAt": mine, "priority": 3})
        new_due = self.now + timedelta(days=9)
        self.events["lab"] = event("event-assignment-101", "Lab report 9 v2 [BIO 201]", new_due)
        self.events["quiz"] = event("event-assignment-102", "Final review quiz v2 [BIO 201]", new_due)
        self.publish()
        self.assertEqual(self.sync()["updated"], 2)
        tasks = self.tasks()
        self.assertEqual((tasks["Lab 9 (group)"]["dueAt"], tasks["Lab 9 (group)"]["priority"]), (mine, 3))
        self.assertEqual(datetime.fromisoformat(tasks["Final review quiz v2"]["dueAt"]), new_due)
        self.assertEqual(tasks["Final review quiz v2"]["displayId"], quiz["displayId"])
        # Use Canvas Date puts the edited date back to the synced one.
        reset = self.api.post(f"/api/lists/{self.list_id}/items/{lab['displayId']}/canvas-date")
        self.assertEqual(datetime.fromisoformat(reset["dueAt"]), new_due)

    def test_left_out_courses_are_hidden_until_checked_again(self):
        self.enable()
        homework = self.tasks()["Homework 12"]
        self.api.patch(f"/api/lists/{self.list_id}/items/{homework['displayId']}", {"status": "Done"})
        self.enable(feedUrl="", skippedCourses=["MATH 105"])
        self.assertNotIn("Homework 12", self.tasks())
        self.assertEqual(next(item for item in self.api.get("/api/lists") if item["id"] == self.list_id)["taskCount"], 3)
        self.enable(feedUrl="", skippedCourses=[])
        self.assertEqual(self.tasks()["Homework 12"]["status"], "Done")

    def test_deleted_assignments_stay_deleted_and_turning_sync_off_keeps_tasks(self):
        self.enable()
        quiz = self.tasks()["Final review quiz"]
        self.api.delete(f"/api/lists/{self.list_id}/items/{quiz['displayId']}")
        self.assertEqual(self.sync()["added"], 0)
        self.assertNotIn("Final review quiz", self.tasks())
        self.api.delete(f"/api/lists/{self.list_id}/canvas")
        tasks = self.tasks()
        self.assertEqual(len(tasks), 3)
        self.assertTrue(all(task["canvas"] is None for task in tasks.values()))
        self.assertIsNone(next(item for item in self.api.get("/api/lists") if item["id"] == self.list_id)["canvas"])

    def test_bad_feeds_are_refused_with_a_reason(self):
        for url, message in [("ftp://school.example/feed.ics", "https://"), ("http://school.example/feed.ics", "https://"),
                             ("https://127.0.0.1:9/feed.ics", "Could not reach")]:
            with self.assertRaises(ApiError) as context:
                self.enable(feedUrl=url)
            self.assertEqual(context.exception.status, 400)
            self.assertIn(message, context.exception.body["error"])
        Feed.text = "<html>Sign in</html>"
        with self.assertRaises(ApiError) as context:
            self.enable()
        self.assertIn("did not return a calendar feed", context.exception.body["error"])
        self.assertIsNone(next(item for item in self.api.get("/api/lists") if item["id"] == self.list_id)["canvas"])

    def test_a_failed_sync_is_recorded_and_keeps_the_tasks(self):
        self.enable()
        Feed.text = "<html>Sign in</html>"
        with self.assertRaises(ApiError) as context:
            self.sync()
        self.assertEqual(context.exception.status, 502)
        canvas = next(item for item in self.api.get("/api/lists") if item["id"] == self.list_id)["canvas"]
        self.assertIn("did not return a calendar feed", canvas["lastError"])
        self.assertEqual(len(self.tasks()), 4)

    def test_due_dates_and_priorities_on_ordinary_tasks(self):
        task = self.api.post(f"/api/lists/{self.list_id}/tasks", {"title": "Buy milk", "description": ""})
        path = f"/api/lists/{self.list_id}/items/{task['displayId']}"
        updated = self.api.patch(path, {"dueAt": "2026-12-15T23:59:00-05:00", "priority": 2})
        self.assertEqual((updated["dueAt"], updated["priority"]), ("2026-12-16T04:59:00.0000000+00:00", 2))
        self.assertEqual(self.api.patch(path, {"dueAt": ""})["dueAt"], None)
        for body in [{"priority": 4}, {"dueAt": "next tuesday"}, {"dueAt": "2026-12-15T23:59:00"}]:
            with self.assertRaises(ApiError) as context:
                self.api.patch(path, body)
            self.assertEqual(context.exception.status, 400)
        with self.assertRaises(ApiError) as context:
            self.api.post(f"{path}/canvas-date")
        self.assertEqual(context.exception.status, 400)

    def test_restoring_a_version_1_backup_upgrades_it(self):
        self.api.post(f"/api/lists/{self.list_id}/tasks", {"title": "From before due dates", "description": ""})
        backup = self.api.download("/api/backup")
        with zipfile.ZipFile(io.BytesIO(backup)) as archive:
            manifest = json.loads(archive.read("manifest.json"))
            database = Path(self.server.data_root.name) / "old.db"
            database.write_bytes(archive.read("tasklist.db"))
        old = sqlite3.connect(database)
        old.executescript("""
            DROP TABLE canvas_assignments; DROP TABLE canvas_skipped_courses; DROP TABLE canvas_lists;
            ALTER TABLE items DROP COLUMN due_at; ALTER TABLE items DROP COLUMN priority;
            PRAGMA user_version = 1;
        """)
        old.close()
        manifest.update(applicationVersion="1.10.0", schemaVersion=1, sha256=hashlib.sha256(database.read_bytes()).hexdigest())
        upload = io.BytesIO()
        with zipfile.ZipFile(upload, "w") as archive:
            archive.writestr("tasklist.db", database.read_bytes())
            archive.writestr("manifest.json", json.dumps(manifest))
        self.assertTrue(self.api.upload_zip("/api/restore", upload.getvalue())["restored"])
        task = self.tasks()["From before due dates"]
        self.assertEqual((task["dueAt"], task["priority"], task["canvas"]), (None, 0, None))


if __name__ == "__main__":
    unittest.main()
