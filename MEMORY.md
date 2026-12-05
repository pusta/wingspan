# MEMORY.md - Long-Term Memory

Curated memories, decisions, and lessons learned. Updated periodically from daily notes.

<!-- project: path:/home/chris/.openclaw/workspace/wingspan -->

## Key Facts & Decisions

- 2026-12-05: Cookie path must cover all related endpoints. `/api/import/united` doesn't match `/api/import/united-itinerary/...` — use `/api/import` for shared auth cookies.
- 2026-12-05: JS handler binding at startup only works if mode is known at init time. Use dynamic binding on mode change, or bind both sets and toggle active/inactive.
- 2026-12-05: CSS `display` rules override browser `hidden` attribute behavior. Add `[hidden] { display: none !important; }` overrides when elements have explicit display declarations.
- 2026-12-05: Never delete mutable state (like `entry["rows"]`) that's needed for retry/idempotency. Append receipts instead.
- 2026-12-05: United eTicket PDF import feature implemented on branch `email_imports`. Parser uses pdfplumber, extracts segments via regex patterns. Preview → commit flow with cookie-based ownership.

## People & Relationships

- Chris Kapusta — gateway owner, primary user

## Active Projects & Context

- Wingspan travel planner at /home/chris/.openclaw/workspace/wingspan
- Branch `email_imports`: United CSV + PDF itinerary import feature

## Lessons Learned

_(see Key Facts above)_
