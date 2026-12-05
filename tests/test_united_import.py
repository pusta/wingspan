"""Offline United import regression tests; all flight records are synthetic."""
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import database as db
from app.main import app

HEADER = "Transaction Date,Activity Type,Description,Miles\n"
ROW = "2026-01-02,Airline,UA 007A AAA - BBB,0\n"


class ImportTest(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(db, "DB_PATH", Path(temp) / "test.db"))
        conn = db.get_db()
        conn.executescript(db.SCHEMA)
        conn.executemany("INSERT INTO airports(iata,lat,lon) VALUES(?,?,?)",
                         [("AAA", 1, 2), ("BBB", 3, 4)])
        conn.commit()
        conn.close()
        self.client = TestClient(app)

    def upload(self, data):
        return self.client.post("/api/import/united", files={"file": ("test.csv", data)})

    def commit(self, preview, *selected):
        return self.client.post("/api/import/united/" + preview["preview_id"] + "/commit",
                                json={"selected": selected})

    def test_format(self):
        for data in [b"invalid\xff", "Miles,Description\n", HEADER.replace("Miles", "Miles,Miles"),
                     HEADER + '"unfinished']:
            self.assertEqual(self.upload(data).status_code, 400)
        for data in [HEADER + "x" * (5 * 1024 * 1024), HEADER + "x\n" * 10001]:
            self.assertEqual(self.upload(data).status_code, 413)
        p = self.upload('\ufeffMiles,Description,Extra,Activity Type,Transaction Date\r\n'
                        '0,"bonus,\nextra",,Award,\r\n0,AC 3 BBB - AAA,,Airline,2026-01-01').json()
        self.assertEqual([r["status"] for r in p["rows"]], ["skipped", "ready"])
        self.assertEqual(p["rows"][1]["row"], 3)
        self.assertIn("unknown_carrier", p["rows"][1]["warnings"])
        self.assertIn("zero_source_miles", p["rows"][1]["warnings"])

    def test_atomic_corrections_and_retry(self):
        p = self.upload(HEADER + ROW + ROW.replace("01-02", "02-30").replace(",0", ",100")).json()
        self.assertEqual(self.commit(p, {"row": 2}, {"row": 3}).status_code, 422)
        self.assertEqual(self.client.get("/api/flights").json(), [])
        selected = {"row": 3, "edits": {"date": "2026-01-02"}, "distance_source": "confirmed_statute_miles"}
        receipt = self.commit(p, selected).json()
        self.assertEqual(receipt, self.commit(p, selected).json())
        self.assertEqual(self.commit(p, {"row": 2}).status_code, 409)
        f, = self.client.get("/api/flights").json()
        self.assertAlmostEqual(f["distance_nm"], 86.8976)
        self.assertIsNone(f["duration_minutes"])
        self.assertEqual(self.upload(HEADER + ROW.replace("007A", "7A")).json()["rows"][0]["reason"], "duplicate_db")

    def test_duplicate_race(self):
        previews = [self.upload(HEADER + ROW + ROW).json() for _ in range(2)]
        self.assertEqual(previews[0]["rows"][1]["reason"], "duplicate_file")
        with ThreadPoolExecutor() as pool:
            counts = list(pool.map(lambda p: self.commit(p, {"row": 3}).json()["summary"]["imported"], previews))
        self.assertEqual(sorted(counts), [0, 1])

    def test_activity_errors(self):
        p = self.upload(HEADER + ROW.replace("Airline", "Something") +
                        ROW.replace("BBB", "ZZZ") + ROW.replace("BBB", "BBB - CCC")).json()
        self.assertEqual([r["reason"] for r in p["rows"]], ["unsupported_activity", "unknown_airport", "parse_failed"])
        self.assertEqual(self.commit(p, {"row": 2}).status_code, 422)
