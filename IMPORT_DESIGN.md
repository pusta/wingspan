# United activity CSV import — design, not implementation

**Recommendation:** Offer a read-only preview, then insert only the selected, validated flights. Treat the export as evidence of flight activity, not an itinerary or a reliable distance measurement.

## What the supplied export establishes

A CSV-reader inspection of the supplied United My Activity sample found **187 data records: 106 Airline, 52 Non-Air, 29 Award**. All 106 Airline descriptions matched the grammar below (105 UA, one AC); none contained multiple segments. All 106 date/description pairs were distinct. These are parsing results, not a prediction of new database inserts. No private export needs to be checked into the repository.

The actual header is `Transaction Date,Activity Type,Description,PQF,PQP,PQM,PQS,PQD,Miles`. Ignore the five program-specific counters. The brief calls Miles statute distance, but the sample reports **zero for AMS–EWR** and different positive values for repeats of the same flight and route. Do not silently use these values for flight-distance statistics. Their precise accounting meaning is not established here.

## Read and classify

Accept one UTF-8 CSV (allow BOM), using a strict comma-separated CSV reader supporting quoted cells, embedded commas/newlines and CRLF. Trim header whitespace; require the four named activity columns once each, in any order. Reject duplicate headers, malformed quoting or invalid encoding before any insert. Ignore extra named columns. Ignore completely blank records; identify others by logical CSV record number, header = 1. Wrong column count is a row error. Proposed limits: 5 MiB and 10,000 data records; stop on excess.

Trim and case-fold Activity Type. Skip Award (including redeposits) and Non-Air **before** examining description or miles. Report unknown types separately as unsupported skips; do not convert a route-looking award or loyalty adjustment into a flight.

For Airline, trim, uppercase, and full-match the entire Description with this ASCII regex:

~~~regex
(?P<carrier>[A-Z0-9]{2})[ \t]+(?P<number>[0-9]{1,4}[A-Z]?)[ \t]+(?P<origin>[A-Z]{3})[ \t]*-[ \t]*(?P<dest>[A-Z]{3})
~~~

Thus UA 2866 ORD - SFO gives UA / 2866 / ORD / SFO; UA 71 AMS - EWR follows the same rule; AC 1048 YVR - ORD stays AC. Keep the displayed carrier, not an inferred operator or codeshare partner. Preserve flight number as text (including leading zeros); alphanumeric carriers and an optional flight suffix are supported defensively, not inferred from this sample. Never take the first substring of a longer description. Flag multi-leg strings or operating-carrier annotations for review; do not auto-expand, allocate miles across legs, or silently discard trailing text. Enter additional independently verified legs manually.

## Mapping and persistence

Source references: [FlightIn and create/update handlers](app/main.py), [SQLite schema](app/database.py), [route-distance helpers](app/geo.py).

| Destination | Source / availability | Write rule |
|---|---|---|
| date | Transaction Date | Require exact YYYY-MM-DD and a real calendar date. This is a transaction date; allow correction to actual flight date. |
| origin_iata, dest_iata | Description | Uppercase, require distinct airports present in airports.iata. |
| airline_iata | carrier capture | Keep displayed code even when lookup misses. |
| airline | airlines.name by airlines.iata | Fall back to code and warn if not found. |
| flight_number | number capture | Store number/suffix without carrier. |
| distance_nm (DB only) | Physical distance not confirmed | Default to WingSpan airport-coordinate distance. For explicitly user-confirmed statute miles, use Miles × 0.868976; keep precision until display. Show source and both estimates at review. Blank, negative, zero or nonnumeric miles cannot supply physical distance; warn and retain route estimate. |
| aircraft, travel_class, duration_minutes | Unavailable | SQL NULL, not an inferred class or duration. |
| seat, notes | Unavailable | SQL NULL. |

FlightIn has no distance_nm. Its create handler computes distance and estimates duration when omitted; PUT also recomputes both. Do not loop over POST /api/flights. Share airport validation and distance helpers but pass resolved values through a transaction-aware insertion function. No new flight columns are necessary for this mapping. For later edits, preserve stored distance and null duration if route and relevant values have not changed; distinguish unchanged from an explicit request to estimate. Verify null durations display as unknown, not zero.

## Proposed API contract

1. **POST /api/import/united** (multipart, field `file`): parse, validate, resolve lookups and check duplicates; never insert. Add multipart parsing support to [requirements](requirements.txt). Return 200 with a short-lived opaque preview ID tied to the caller/session; retain parsed rows server-side, not the raw upload. Do not log file contents.
2. **POST /api/import/united/{preview_id}/commit** (JSON): accept `{"selected":[{"row":2,"edits":{"date":"2026-01-15"},"distance_source":"route"}]}` (illustrative). Unlisted rows are unchecked. Allow only date, carrier, number, origin and destination corrections; allow distance_source = route or confirmed_statute_miles. Revalidate every selection and resolve names/distances on the server. Disallow selecting non-flight activity, forged row IDs or repeated IDs. Return 410 for expired previews; reject changed requests against a consumed preview with 409. Replay of the identical successful request returns the original receipt.
3. Key: ISO date + ordered origin/destination + normalized flight identifier (carrier and number, so different airlines' flight 17 do not collide). Normalize whitespace, case, optional matching carrier prefix in existing flight numbers and numeric leading zeros for comparison only. Check both existing flights and earlier selected rows; first eligible row in file order wins. Missing legacy carrier/number or ambiguous identity on the same date/route merits review, not an automatic match. Under a SQLite write transaction (BEGIN IMMEDIATE), recheck the keys before inserts to serialize concurrent imports. No overwrite. Record receipt with inserts atomically. If a selected row is invalid, return 422 identifying rows with no inserts; unexpected DB failures roll back all inserts.

Response example (synthetic three-row preview; skipped details may be collapsed in the UI):

~~~json
{
  "phase":"preview","preview_id":"opaque-id",
  "summary":{"total_rows":3,"ready":1,"skipped":1,"imported":0,"errors":1},
  "rows":[
    {"row":2,"status":"ready","flight":{"date":"2026-01-15","airline_iata":"UA","airline":"United Airlines","flight_number":"71","origin_iata":"AMS","dest_iata":"EWR","duration_minutes":null},"source_miles":0,"distance_source":"route","warnings":["zero_source_miles"]},
    {"row":3,"status":"skipped","reason":"award"},
    {"row":4,"status":"error","field":"description","reason":"ambiguous_segments"}
  ]
}
~~~

Include resolved distance_nm and route estimate in full ready projections. On commit use the same envelope with phase=commit, ready=0; inserted rows have status=imported and flight_id. All data rows belong to exactly one counter: total_rows = ready + imported + skipped + errors. In preview, definite duplicates count as skipped (reason duplicate_file or duplicate_db); allow re-evaluation after edits or selection changes. At commit, unselected valid candidates count as skipped/unselected; unresolved invalid rows remain errors. File-level failures use 400 for invalid format (list missing headers), 413 for limits; no preview or mutations.

## Screen flow

Nav: **Map | Flights | Import | Stats | + Add Flight** (extend [navigation](static/index.html) and [view switching](static/app.js)).

- **Upload:** United My Activity CSV → “Drop CSV here or Choose file” (real labelled file input, keyboard accessible). Explain which activities are skipped. Upload opens preview only.
- **Review:** counts above a table: Include | CSV row | Date | Carrier / No. | From → To | Source miles / proposed NM | Status. Use text labels as well as color; filter Ready / Skipped / Needs attention. Expand a row for original description, editable fields, distance choice and inline messages. Keep unknown airports and ambiguous legs unchecked until corrected. A corrected row must pass the same validation as a new one. Changing selection updates counts. Cancel discards the preview; “Import N selected flights” is the only write action.
- **Result:** show imported / skipped by reason / errors with row references. Link to Flights, refresh flight/map/stat views, and offer another upload. Distinguish network failure from confirmed success; retry the same commit for its receipt.

## Acceptance checks for implementation

Run the supplied sample against empty seeded tables: 106 candidates, 81 activity skips, no grammar errors; check AC and both international directions independently. Re-import after a successful complete commit: zero additional flights. Also test BOM, reordered/extra/missing headers, quoted newlines, invalid dates/airports, unknown types, multi-leg text, edits that create duplicates, concurrent commits, retry after lost response, cancellation, null duration and zero source miles. Use synthetic fixtures for committed tests.
