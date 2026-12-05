# Stored XSS fix

Flight cards, airline logos, year options, statistics, and autocomplete suggestions now use DOM elements and text instead of HTML strings. Map tooltips pass Leaflet a text-filled element rather than a string. Suggestion metadata still uses JSON, and the existing CSS classes, button actions, and API endpoints are unchanged. The escapeHtml() helper was retained.

Verification: node --check static/app.js and git diff --check -- static/app.js passed. A source audit found no remaining innerHTML, outerHTML, or insertAdjacentHTML usage in static/app.js. Browser interactions were not tested.
