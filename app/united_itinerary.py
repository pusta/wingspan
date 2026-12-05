"""Preview United eTicket PDF itineraries without writing flight data."""
import re
import secrets
import time
import uuid
from contextlib import closing
from datetime import date
from threading import Lock
from typing import Any

import pdfplumber

from fastapi import APIRouter, File, Form, HTTPException, Request, Response, UploadFile

from . import database as db
from .united_import import Lookups

router = APIRouter(prefix="/api/import/united-itinerary")
LIMIT = 5 * 1024 * 1024
previews = {}
lock = Lock()

# Regex patterns from design doc
SEGMENT_HEADER = re.compile(
    r"^Flight (\d+) of (\d+) ([A-Z0-9]{2})\s*(\d{1,4}[A-Z]?) Class: (.+?)(?: \(([A-Z])\))?$",
    re.MULTILINE,
)
AIRPORT_PAIR = re.compile(r"^(.+?) \(([A-Z]{3})\) (.+?) \(([A-Z]{3})\)$")
TRAVELER_DETAILS = re.compile(r"Traveler Details", re.MULTILINE)
SEAT_PATTERN = re.compile(r"\b([A-Z]{3})-([A-Z]{3}) (\d{1,3}[A-Z])\b")
CONFIRMATION_PATTERN = re.compile(r"Confirmation Number:[ \t]*(?:\n[ \t]*)?([A-Z0-9]{6})\b", re.MULTILINE)
TICKET_PATTERN = re.compile(r"\beTicket number:\s*(\d{13})\b", re.MULTILINE)


def normalize(text: str) -> str:
    """Normalize Unicode NFKC and collapse whitespace per line."""
    import unicodedata

    normalized = unicodedata.normalize("NFKC", text)
    lines = []
    for line in normalized.splitlines():
        # Collapse horizontal whitespace but preserve leading/trailing for parsing
        collapsed = re.sub(r"[ \t]+", " ", line).strip()
        lines.append(collapsed)
    return "\n".join(lines)


def parse_date(date_str: str) -> str | None:
    """Parse date like 'Sep 9, 2026' or 'Wed, Sep 9, 2026' into ISO date."""
    import unicodedata

    normalized = unicodedata.normalize("NFKC", date_str)
    cleaned = normalized.replace(",", " ").strip()
    # Collapse multiple spaces
    cleaned = re.sub(r"\s+", " ", cleaned)
    parts = cleaned.split()
    # Find the month name (first token that looks like a month)
    months = {
        "jan": "01", "feb": "02", "mar": "03", "apr": "04",
        "may": "05", "jun": "06", "jul": "07", "aug": "08",
        "sep": "09", "oct": "10", "nov": "11", "dec": "12",
    }
    for i, part in enumerate(parts):
        if part.lower() in months:
            month_num = months[part.lower()]
            # Day should be next, year after that
            if i + 2 < len(parts):
                day = parts[i + 1].zfill(2)
                year = parts[i + 2]
                return f"{year}-{month_num}-{day}"
            return None
    return None


def parse_time(time_str: str) -> str | None:
    """Parse time like '1:07 PM' into HH:MM format."""
    match = re.match(r"(\d{1,2}):(\d{2})\s*([AP]M)", time_str.strip(), re.IGNORECASE)
    if not match:
        return None
    hour, minute, ampm = match.groups()
    hour = int(hour)
    if ampm.upper() == "PM" and hour != 12:
        hour += 12
    elif ampm.upper() == "AM" and hour == 12:
        hour = 0
    return f"{hour:02d}:{minute}:00"


def extract_segments(text: str):
    """Extract flight segments from normalized PDF text.

    Returns (segments, warnings) tuple.
    """
    segments = []
    warnings = []

    # Keep full text available for seat lookups; truncate only for segment scanning
    full_text = text
    traveler_match = TRAVELER_DETAILS.search(text)
    if traveler_match:
        text = text[: traveler_match.start()]

    # Find all segment headers
    segment_headers = list(SEGMENT_HEADER.finditer(text))
    if not segment_headers:
        return segments, warnings

    # Determine total segments from header
    total_segments = int(segment_headers[0].group(2))

    if len(segment_headers) != total_segments:
        warnings.append(
            f"Itinerary declares {total_segments} segments but only "
            f"{len(segment_headers)} were found — trailing segments are missing"
        )

    for i, header in enumerate(segment_headers):
        seg_num = int(header.group(1))
        if seg_num != i + 1:
            warnings.append(f"Segment index mismatch at position {i}")

        airline = header.group(3)
        number = header.group(4)
        cabin_class = header.group(5)
        cabin_code = header.group(6) if header.lastindex and header.lastindex >= 6 else None

        # Collect lines between this header and the next (or end of text)
        end_pos = segment_headers[i + 1].start() if i + 1 < len(segment_headers) else len(text)
        body_lines = text[header.end():end_pos].strip().split("\n")
        body_lines = [l.strip() for l in body_lines if l.strip()]

        # Parse segment body lines: date → time → airport(s)
        dep_date = None
        arr_date = None
        dep_time = None
        arr_time = None
        origin_iata = None
        dest_iata = None

        for idx, line in enumerate(body_lines):
            # Date line: may contain one or two dates (e.g., "Wed, Sep 09, 2026" or
            # "Wed, Sep 09, 2026 Wed, Sep 09, 2026")
            if dep_date is None:
                date_parts = re.findall(
                    r"([A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{4})", line
                )
                if date_parts:
                    dep_date = parse_date(date_parts[0])
                    if len(date_parts) > 1:
                        arr_date = parse_date(date_parts[1])
                    continue

            # Time line: two times (e.g., "01:07 PM 02:41 PM")
            time_match = re.search(
                r"(\d{1,2}:\d{2}\s*[AP]M)\s+(\d{1,2}:\d{2}\s*[AP]M)", line, re.IGNORECASE
            )
            if time_match:
                dep_time = parse_time(time_match.group(1))
                arr_time = parse_time(time_match.group(2))
                continue

            # Airport pair line (e.g., "Albany, NY, US (ALB) Chicago, IL, US (ORD)")
            airport_match = AIRPORT_PAIR.match(line)
            if airport_match:
                origin_iata = airport_match.group(2)
                dest_iata = airport_match.group(4)
                continue

        # Seat: scan full text for route+seat pattern matching this segment's route
        seat = None
        if origin_iata and dest_iata:
            route_seat = re.search(
                rf"\b{origin_iata}-{dest_iata} (\d{{1,3}}[A-Z])\b",
                full_text,
            )
            if route_seat:
                seat = route_seat.group(1)

        # Build segment dict
        segment = {
            "date": dep_date,
            "departure_time": dep_time,
            "arrival_time": arr_time,
            "origin_iata": origin_iata,
            "dest_iata": dest_iata,
            "airline_iata": airline,
            "flight_number": number,
            "cabin_class": cabin_class,
            "cabin_code": cabin_code,
            "seat": seat,
        }

        # Validate required fields
        if not all([segment["date"], segment["origin_iata"], segment["dest_iata"]]):
            warnings.append(f"Missing required fields for segment {seg_num}")
            continue

        segments.append(segment)

    return segments, warnings


def extract_summary_fields(text: str) -> dict[str, str | None]:
    """Extract traveler info, ticket number, confirmation from PDF."""
    result = {
        "confirmation": None,
        "traveler": None,
        "ticket_number": None,
    }

    # Extract confirmation number
    conf_match = CONFIRMATION_PATTERN.search(text)
    if conf_match:
        result["confirmation"] = conf_match.group(1)

    # Extract ticket number
    ticket_match = TICKET_PATTERN.search(text)
    if ticket_match:
        result["ticket_number"] = ticket_match.group(1)

    return result


@router.post("")
async def preview_pdf(
    file: UploadFile,
    request: Request,
    response: Response,
):
    """Parse United eTicket PDF and return itinerary preview."""
    # Read file with size limit
    data = await file.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise HTTPException(413, "PDF exceeds 5 MiB")

    # Try to open as PDF
    from io import BytesIO

    buf = BytesIO(data)
    try:
        pdf = pdfplumber.open(buf)
    except Exception as e:
        raise HTTPException(400, f"Invalid PDF: {e}")

    # Check for encryption
    if pdf.metadata.get("/Encrypted"):
        pdf.close()
        raise HTTPException(400, "Encrypted PDF not supported")

    try:
        # Extract text from all pages
        all_text = ""
        warnings = []
        for page in pdf.pages:
            page_text = normalize(page.extract_text())
            all_text += page_text + "\n\n"

        # Extract segments
        segments, seg_warnings = extract_segments(all_text)
        warnings.extend(seg_warnings)

        if not segments:
            pdf.close()
            raise HTTPException(400, "No flight segments found in PDF")

        # Extract summary fields (discard sensitive data after parsing)
        summary = extract_summary_fields(all_text)
        # Do not store or return ticket numbers, confirmation codes, or loyalty IDs
        summary.pop("ticket_number", None)
        summary.pop("confirmation", None)

        # Build preview rows
        rows = []
        for i, seg in enumerate(segments):
            row = {
                "row": i + 1,
                "status": "ready",
                "flight": {
                    "date": seg["date"],
                    "airline_iata": seg["airline_iata"],
                    "flight_number": seg["flight_number"],
                    "origin_iata": seg["origin_iata"],
                    "dest_iata": seg["dest_iata"],
                    "duration_minutes": None,
                    "aircraft": None,
                    "seat": seg.get("seat"),
                    "travel_class": seg.get("cabin_class"),
                    "notes": None,
                },
                "source_miles": None,
                "warnings": [],
            }
            rows.append(row)

    finally:
        pdf.close()

    # Generate preview ID
    token = uuid.uuid4().hex
    owner = request.cookies.get("wingspan_import")
    if not owner or not re.fullmatch(r"[0-9a-f]{64}", owner):
        owner = secrets.token_hex(32)
        response.set_cookie(
            "wingspan_import",
            owner,
            httponly=True,
            samesite="strict",
            secure=request.url.scheme == "https",
            path="/api/import",
        )

    with lock:
        now = time.monotonic()
        for key in list(previews):
            if previews[key]["expires"] <= now:
                del previews[key]
        if len(previews) >= 16:
            del previews[next(iter(previews))]
        previews[token] = dict(expires=now + 1800, owner=owner, rows=rows, warnings=warnings)

    return {
        "preview_id": token,
        "rows": rows,
        "summary": {
            "total_rows": len(rows),
            "ready": len(rows),
            "skipped": 0,
            "errors": 0,
            "imported": 0,
        },
        "warnings": warnings,
    }


@router.post("/{preview_id}/commit")
async def commit_itinerary(preview_id: str, request: Request):
    """Commit selected itinerary segments to database."""
    from .database import insert_flight

    with lock:
        entry = previews.get(preview_id)
        if not entry or entry["expires"] <= time.monotonic() or entry["owner"] != request.cookies.get("wingspan_import"):
            raise HTTPException(410, "Preview expired; upload again")

        body = await request.json()
        selected = body.get("selected", [])

        # Validate and build choices dict; reject empty selections
        if not selected:
            raise HTTPException(422, "No rows selected")

        choices = {}
        for s in selected:
            n = s.get("row")
            if n is None or not isinstance(n, int):
                raise HTTPException(422, f"Invalid selection row: {n!r}")
            if n in choices:
                raise HTTPException(422, f"Duplicate row selected: {n}")
            choices[n] = s

        candidates = {r["row"] for r in entry["rows"] if "flight" in r}
        if not choices.keys() <= candidates:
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
                edits = selection.get("edits", {})
                f.update(edits)

                # Resolve distance using route calculation
                result = lookup.resolve(dict(row=n, flight=f, source_miles=None), "route")

                if result["status"] == "error":
                    raise HTTPException(422, f"Row {n}: {result['reason']}")
                if result["status"] == "ready":
                    results.append(dict(row=n, status="imported", flight_id=insert_flight(conn, f)))
                else:
                    results.append(dict(row=n, status="skipped", reason=result["reason"]))

        receipt = {
            "phase": "commit",
            "rows": results,
            "summary": {
                "total_rows": len(results),
                "ready": sum(1 for r in results if r["status"] == "ready"),
                "skipped": sum(1 for r in results if r["status"] == "skipped"),
                "errors": sum(1 for r in results if r["status"] == "error"),
                "imported": sum(1 for r in results if r["status"] == "imported"),
            },
        }

        entry.setdefault("receipts", []).append(receipt)
        entry["committed"] = True

        return receipt
