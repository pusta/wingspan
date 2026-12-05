"""Preview United activity exports without writing flight data."""
import csv
import io
import math
import re
import secrets
import time
import uuid
from contextlib import closing
from datetime import date
from threading import Lock
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response, UploadFile
from pydantic import BaseModel, ConfigDict, Field, StrictInt

from . import database as db
from .geo import haversine_km, km_to_nm

router = APIRouter(prefix="/api/import/united")
LIMIT = 5 * 1024 * 1024
HEADERS = {"Transaction Date", "Activity Type", "Description", "Miles"}
SEGMENT = re.compile(r"([A-Z0-9]{2})[ \t]+([0-9]{1,4}[A-Z]?)[ \t]+([A-Z]{3})[ \t]*-[ \t]*([A-Z]{3})", re.ASCII)
previews = {}
lock = Lock()


class Edits(BaseModel):
    model_config = ConfigDict(extra="forbid")
    date: str | None = None
    airline_iata: str | None = None
    flight_number: str | None = None
    origin_iata: str | None = None
    dest_iata: str | None = None


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    row: StrictInt
    edits: Edits = Field(default_factory=Edits)
    distance_source: Literal["route", "confirmed_statute_miles"] = "route"


class Commit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    selected: list[Selection] = Field(max_length=10000)


def identity(f):
    carrier = (f["airline_iata"] or "").strip().upper()
    number = "".join((f["flight_number"] or "").upper().split())
    if carrier and number.startswith(carrier) and re.fullmatch(r"[0-9]+[A-Z]?", number[len(carrier):]):
        number = number[len(carrier):]
    number = re.sub(r"^0+(?=[0-9])", "", number)
    return (f["date"], f["origin_iata"], f["dest_iata"], carrier, number)


class Lookups:
    def __init__(self, conn):
        self.airports = {r[0]: (r[1], r[2]) for r in conn.execute("SELECT iata, lat, lon FROM airports")}
        self.airlines = dict(conn.execute("SELECT iata, name FROM airlines"))
        self.existing = {identity(r) for r in conn.execute(
            "SELECT date, origin_iata, dest_iata, airline_iata, flight_number FROM flights")}
        self.ambiguous = {k[:3] for k in self.existing if not all(k[3:])}
        self.seen = set()

    def resolve(self, row, source="route"):
        f = row["flight"]
        warnings = row["warnings"] = []
        def error(field, reason):
            return dict(row, status="error", field=field, reason=reason)
        try:
            if date.fromisoformat(f["date"]).isoformat() != f["date"]:
                raise ValueError
        except (ValueError, TypeError):
            return error("date", "invalid_date")
        for field, pattern in (("airline_iata", r"[A-Z0-9]{2}"), ("flight_number", r"[0-9]{1,4}[A-Z]?")):
            if not re.fullmatch(pattern, f[field] or ""):
                return error(field, "invalid_identifier")
        for field in ("origin_iata", "dest_iata"):
            if f[field] not in self.airports:
                return error(field, "unknown_airport")
        if f["origin_iata"] == f["dest_iata"]:
            return error("dest_iata", "same_airport")
        f["airline"] = self.airlines.get(f["airline_iata"], f["airline_iata"])
        if f["airline_iata"] not in self.airlines:
            warnings.append("unknown_carrier")
        miles = row["source_miles"]
        if miles is None or miles <= 0:
            warnings.append("invalid_source_miles" if miles is None else
                            "zero_source_miles" if miles == 0 else "negative_source_miles")
        route = km_to_nm(haversine_km(*self.airports[f["origin_iata"]], *self.airports[f["dest_iata"]]))
        row["route_distance_nm"] = f["distance_nm"] = route
        row["distance_source"] = source
        if source == "confirmed_statute_miles":
            if miles is None or miles <= 0:
                return error("distance_source", "invalid_source_miles")
            f["distance_nm"] = miles * 0.868976
        key = identity(f)
        if key in self.existing or key in self.seen:
            reason = "duplicate_db" if key in self.existing else "duplicate_file"
            warnings.append(reason)
            return dict(row, status="skipped", reason=reason)
        if key[:3] in self.ambiguous:
            warnings.append("possible_legacy_duplicate")
        self.seen.add(key)
        return dict(row, status="ready")


def parse(data, lookup):
    reader = csv.reader(io.StringIO(data.decode("utf-8-sig"), newline=""), strict=True)
    headers = [h.strip() for h in next(reader, [])]
    missing = HEADERS.difference(headers)
    if missing or len(set(headers)) != len(headers):
        raise HTTPException(400, "Missing columns: " + ", ".join(sorted(missing)) if missing else "Duplicate columns")
    rows = []
    for n, cells in enumerate(reader, 2):
        if not any(c.strip() for c in cells):
            continue
        if len(rows) == 10000:
            raise HTTPException(413, "CSV exceeds 10,000 records")
        record = dict(zip(headers, (c.strip() for c in cells)))
        row = {"row": n}
        if len(cells) != len(headers):
            row.update(status="error", field="row", reason="column_count")
        elif (activity := record["Activity Type"].casefold()) != "airline":
            row.update(status="skipped", reason={"award": "award", "non-air": "non_air"}.get(activity, "unsupported_activity"))
        else:
            desc = row["description"] = record["Description"]
            match = SEGMENT.fullmatch(desc.upper()) if desc.isascii() else None
            if not match:
                row.update(status="error", field="description", reason="parse_failed")
            else:
                carrier, number, origin, dest = match.groups()
                try:
                    miles = float(record["Miles"])
                    if not math.isfinite(miles):
                        raise ValueError
                except ValueError:
                    miles = None
                row.update(flight=dict(date=record["Transaction Date"], airline_iata=carrier,
                                       flight_number=number, origin_iata=origin, dest_iata=dest,
                                       duration_minutes=None), source_miles=miles)
                row = lookup.resolve(row)
        rows.append(row)
    return rows


def envelope(phase, rows):
    summary = dict(total_rows=len(rows), ready=0, skipped=0, errors=0, imported=0)
    for r in rows:
        summary["errors" if r["status"] == "error" else r["status"]] += 1
    return dict(phase=phase, rows=rows, summary=summary)


@router.post("")
def preview(file: UploadFile, request: Request, response: Response):
    data = file.file.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise HTTPException(413, "CSV exceeds 5 MiB")
    try:
        with closing(db.get_db()) as conn:
            rows = parse(data, Lookups(conn))
    except (UnicodeDecodeError, csv.Error):
        raise HTTPException(400, "Expected valid UTF-8 comma-separated CSV")
    token = uuid.uuid4().hex
    owner = request.cookies.get("wingspan_import")
    if not owner or not re.fullmatch(r"[0-9a-f]{64}", owner):
        owner = secrets.token_hex(32)
        response.set_cookie("wingspan_import", owner, httponly=True, samesite="strict",
                            secure=request.url.scheme == "https", path="/api/import/united")

    with lock:
        now = time.monotonic()
        for key in list(previews):
            if previews[key]["expires"] <= now:
                del previews[key]
        if len(previews) >= 16:
            del previews[next(iter(previews))]
        previews[token] = dict(expires=now + 1800, owner=owner, rows=rows)
    return dict(envelope("preview", rows), preview_id=token)


@router.post("/{preview_id}/commit")
def commit(preview_id: str, body: Commit, request: Request):
    with lock:
        entry = previews.get(preview_id)
        if not entry or entry["expires"] <= time.monotonic() or entry["owner"] != request.cookies.get("wingspan_import"):
            raise HTTPException(410, "Preview expired; upload again")
        if "receipt" in entry:
            if body == entry["request"]:
                return entry["receipt"]
            raise HTTPException(409, "Preview already committed")
        choices = {s.row: s for s in body.selected}
        candidates = {r["row"] for r in entry["rows"] if "flight" in r}
        if len(choices) != len(body.selected) or not choices.keys() <= candidates:
            raise HTTPException(422, "Unknown, repeated or non-flight row selected")
        results = []
        with closing(db.get_db()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            lookup = Lookups(conn)
            for row in entry["rows"]:
                n = row["row"]
                if n not in choices:
                    status = "skipped" if row["status"] == "ready" else row["status"]
                    results.append(dict(row=n, status=status, reason=row.get("reason", "unselected")))
                    continue
                selection = choices[n]
                f = dict(row["flight"])
                f.update(selection.edits.model_dump(exclude_unset=True))
                result = lookup.resolve(dict(row=n, flight=f, source_miles=row["source_miles"]), selection.distance_source)
                if result["status"] == "error":
                    raise HTTPException(422, f"Row {n}: {result['reason']}")
                if result["status"] == "ready":
                    results.append(dict(row=n, status="imported", flight_id=db.insert_flight(conn, f)))
                else:
                    results.append(dict(row=n, status="skipped", reason=result["reason"]))
        receipt = envelope("commit", results)
        entry.update(receipt=receipt, request=body)
        del entry["rows"]
        return receipt
