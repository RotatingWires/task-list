"""File > Automatic Backups... against the real server on a throwaway data folder. The same file in TaskList and
SpendTracker. Run: python3 -m unittest discover -s tests"""

import io
import json
import re
import tempfile
import time
import unittest
import zipfile
from datetime import datetime, timedelta
from pathlib import Path

from server import APP, ApiError, Server, build

PREFIX = f"{APP.lower()}-backup-"
NAME = re.compile(re.escape(PREFIX) + r"\d{8}-\d{6}\.zip")


def setUpModule():
    build()


def settings(folder, **changes):
    return {"enabled": True, "frequency": "daily", "time": "02:00", "day": 0, "folder": str(folder), "keep": 30, **changes}


class AutoBackupTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="auto-backup-test-")))

    def start(self, prepare=None):
        self.server = Server(prepare)
        self.addCleanup(self.server.stop)
        self.api = self.server.logged_in_client()

    def backups(self):
        return sorted(path.name for path in self.folder.iterdir() if NAME.fullmatch(path.name))

    def assert_rejected(self, body, message):
        with self.assertRaises(ApiError) as context:
            self.api.put("/api/auto-backup", body)
        self.assertEqual(context.exception.status, 400)
        self.assertIn(message, context.exception.body["error"])

    def test_starts_off_and_rejects_bad_settings(self):
        self.start()
        state = self.api.get("/api/auto-backup")
        self.assertFalse(state["enabled"])
        self.assertEqual((state["folder"], state["keep"], state["nextRunAt"]), ("", 30, None))
        self.assert_rejected(settings(""), "Enter the folder")
        self.assert_rejected(settings("relative/folder"), "full path")
        self.assert_rejected(settings(self.folder, frequency="monthly"), "every hour")
        self.assert_rejected(settings(self.folder, time="25:00"), "HH:MM")
        self.assert_rejected(settings(self.folder, day=7), "day of the week")
        self.assert_rejected(settings(self.folder, keep=-1), "Keep between")
        blocker = self.folder / "a-file"
        blocker.write_text("not a folder")
        self.assert_rejected(settings(blocker / "inside"), "cannot write")
        self.assert_rejected({"enabled": True}, "every automatic backup setting")
        self.assertFalse(self.api.get("/api/auto-backup")["enabled"])
        self.assertEqual(list(self.folder.iterdir()), [blocker], "a rejected save leaves no test files behind")

    def test_back_up_now_saves_the_download_zip_and_keeps_the_newest(self):
        self.start()
        download = zipfile.ZipFile(io.BytesIO(self.api.download("/api/backup")))
        for day in range(1, 6):
            (self.folder / f"{PREFIX}2020010{day}-020000.zip").write_bytes(b"old")
        (self.folder / "notes.txt").write_text("keep me")
        (self.folder / f"{PREFIX}manual-copy.zip").write_bytes(b"other name")

        saved = self.api.put("/api/auto-backup", settings(self.folder, keep=2))
        self.assertTrue(saved["enabled"])
        self.assertIsNotNone(saved["nextRunAt"])
        state = self.api.post("/api/auto-backup/run")
        self.assertIsNone(state["lastError"])
        self.assertTrue(NAME.fullmatch(state["lastFile"]))
        self.assertEqual(self.backups(), [f"{PREFIX}20200105-020000.zip", state["lastFile"]])
        self.assertTrue((self.folder / "notes.txt").exists())
        self.assertTrue((self.folder / f"{PREFIX}manual-copy.zip").exists())
        self.assertFalse(any(path.name.endswith(".partial") for path in self.folder.iterdir()))
        with zipfile.ZipFile(self.folder / state["lastFile"]) as backup:
            self.assertEqual(sorted(backup.namelist()), sorted(download.namelist()))
            self.assertFalse(any("auto-backup" in name for name in backup.namelist()))
            manifest = json.loads(backup.read("manifest.json"))
            self.assertTrue(str(manifest["format"]).startswith(APP.lower()))

        self.server.restart()
        self.api = self.server.logged_in_client()
        state = self.api.get("/api/auto-backup")
        self.assertEqual((state["folder"], state["keep"], state["lastFile"]), (str(self.folder), 2, self.backups()[-1]))

    def test_back_up_now_reports_a_folder_that_went_away(self):
        self.start()
        target = self.folder / "removed"
        self.api.put("/api/auto-backup", settings(target))
        target.rmdir()
        target.parent.chmod(0o500)
        self.addCleanup(target.parent.chmod, 0o700)
        with self.assertRaises(ApiError) as context:
            self.api.post("/api/auto-backup/run")
        self.assertEqual(context.exception.status, 500)
        self.assertIn("Could not save a backup", context.exception.body["error"])
        self.assertIn("Could not save a backup", self.api.get("/api/auto-backup")["lastError"])

    def test_a_backup_missed_while_stopped_runs_at_startup(self):
        two_days_ago = (datetime.now().astimezone() - timedelta(days=2)).isoformat()

        def prepare(data_dir):
            (data_dir / "auto-backup.json").write_text(json.dumps(
                {**settings(self.folder, frequency="hourly"), "savedAt": two_days_ago, "lastAttemptAt": two_days_ago}))

        self.start(prepare)
        deadline = time.time() + 20
        while not self.backups() and time.time() < deadline:
            time.sleep(0.3)
        self.assertEqual(len(self.backups()), 1)
        state = self.api.get("/api/auto-backup")
        self.assertEqual(state["lastFile"], self.backups()[0])
        self.assertGreater(datetime.fromisoformat(state["nextRunAt"]), datetime.now().astimezone())

    def test_download_uses_the_same_name(self):
        self.start()
        request = self.api.opener.open(self.server.url + "/api/backup")
        with request:
            disposition = request.headers["Content-Disposition"]
        self.assertTrue(NAME.search(disposition), disposition)


if __name__ == "__main__":
    unittest.main()
