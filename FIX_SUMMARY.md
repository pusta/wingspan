# Stored XSS fix

Flight cards, airline logos, year options, statistics, and autocomplete suggestions now use DOM elements and text instead of HTML strings. Map tooltips pass Leaflet a text-filled element rather than a string. Suggestion metadata still uses JSON, and the existing CSS classes, button actions, and API endpoints are unchanged. The escapeHtml() helper was retained.

Verification: node --check static/app.js and git diff --check -- static/app.js passed. A source audit found no remaining innerHTML, outerHTML, or insertAdjacentHTML usage in static/app.js. Browser interactions were not tested.

## Configurable basemap

WingSpan reads the browser-visible CARTO basemap key from `CARTO_API_KEY` via `/api/config`. The map waits for configuration, then uses CARTO dark tiles with the encoded key or OpenStreetMap Standard when no key is available. Docker Compose and `.env.example` document setup. Route drawing and CSS are unchanged.

Verification: JavaScript and Python syntax checks passed. Live tile rendering was not tested.

## United My Activity CSV import

- Added an Import tab with file selection or drag-and-drop, a paginated review table, editable flights, explicit distance choices and a per-row receipt.
- Previewing does not write flights. Selection is validated again inside one SQLite write transaction; duplicates are skipped, and retrying the same successful commit returns its receipt. Session-bound previews and receipts are kept in memory for up to 30 minutes (16 entries).
- Default distances use the same airport coordinates and calculation as manual entry. Imported durations stay unknown. No schema migration or private export was added.
- Verified against the supplied export and a temporary database seeded from OpenFlights: 187 records, 106 flights, 81 activity skips, zero parsing errors; re-upload after importing all 106 yielded zero ready flights.
- Regression checks: `python3 -m unittest discover -s tests` (requires httpx), `python3 -m compileall -q app`, and `node --check static/app.js`.
