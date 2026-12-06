// WingSpan frontend — vanilla JS, no build step.
const API = "/api";

let flightsData = [];
let map, flightsLayer;

document.addEventListener("DOMContentLoaded", async () => {
  initNav();
  const config = await loadConfig();
  initMap(config.cartoKey);
  initForm();
  initAutocomplete({
    searchId: "origin-search",
    suggestionsId: "origin-suggestions",
    searchUrl: `${API}/airports/search`,
    hiddenFields: { "origin-iata": "iata" },
    renderItem: airportSuggestion,
  });
  initAutocomplete({
    searchId: "dest-search",
    suggestionsId: "dest-suggestions",
    searchUrl: `${API}/airports/search`,
    hiddenFields: { "dest-iata": "iata" },
    renderItem: airportSuggestion,
  });
  initAutocomplete({
    searchId: "airline-search",
    suggestionsId: "airline-suggestions",
    searchUrl: `${API}/airlines/search`,
    hiddenFields: { "airline-iata": "iata", "airline-name": "name" },
    allowFreeText: true,           // let the user type a carrier we haven't seeded
    freeTextHiddenField: "airline-name",
    renderItem: airlineSuggestion,
  });
  loadFlights();
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function suggestion(item, values, label, location) {
  const node = element("div", "suggestion");
  node.dataset.values = JSON.stringify(values);
  node.dataset.label = label;
  const title = element("div");
  title.append(element("span", "code", item.iata), element("span", "name", item.name));
  node.append(title);
  if (location) node.append(element("div", "loc", location));
  return node;
}

function airportSuggestion(a) {
  const location = `${a.city ?? ""}, ${a.country ?? ""}`;
  return suggestion(a, {iata: a.iata}, `${a.iata} — ${location}`, location);
}

function airlineSuggestion(a) {
  return suggestion(a, {iata: a.iata, name: a.name}, `${a.iata} — ${a.name ?? ""}`, a.country);
}

/* ---------- View switching ---------- */
function initNav() {
  document.querySelectorAll("nav button").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });
}

function switchView(name) {
  document.querySelectorAll("nav button").forEach((b) =>
    b.classList.toggle("active", b.dataset.view === name)
  );
  document.querySelectorAll(".view").forEach((v) =>
    v.classList.toggle("active", v.id === `view-${name}`)
  );
  if (name === "map" && map) {
    setTimeout(() => {
      map.invalidateSize();
      updateMinZoom();
    }, 50);
  }
  if (name === "stats") loadStats();
}

/* ---------- Map ---------- */
async function loadConfig() {
  try {
    const response = await fetch(`${API}/config`);
    if (response.ok) return (await response.json()) ?? {};
  } catch {
    // Use the no-key basemap if configuration is unavailable.
  }
  return {};
}

function initMap(cartoKey) {
  const world = L.latLngBounds([-85.05112878, -180], [85.05112878, 180]);
  map = L.map("map", {
    zoomControl: true,
    worldCopyJump: false,
    maxBounds: world,
    maxBoundsViscosity: 1,
  }).setView([20, 0], 2);
  const attribution = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
  if (cartoKey) {
    L.tileLayer(`https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=${encodeURIComponent(cartoKey)}`, {
      attribution: attribution + ' &copy; <a href="https://carto.com/attributions">CARTO</a>',
      subdomains: "abcd",
      maxZoom: 10,
      noWrap: true,
    }).addTo(map);
  } else {
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution,
      maxZoom: 10,
      noWrap: true,
    }).addTo(map);
  }
  flightsLayer = L.layerGroup().addTo(map);

  // Set responsive minZoom based on container size
  updateMinZoom();
  // Recalculate after resize
  window.addEventListener('resize', updateMinZoom);
}

// Compute minZoom to fill viewport without blank margins
function updateMinZoom() {
  const container = map.getContainer();
  const width = container.clientWidth;
  const height = container.clientHeight;
  if (width === 0 || height === 0) return;
  const tileSize = 256;
  const maxDim = Math.max(width, height);
  const minZoom = Math.min(10, Math.max(0, Math.ceil(Math.log2(maxDim / tileSize))));
  map.setMinZoom(minZoom);
  // Ensure camera is inside bounds after resize
  map.panInsideBounds(L.latLngBounds([-85.05112878, -180], [85.05112878, 180]), { animate: false });
}

function drawFlights() {
  if (!flightsLayer) return;
  flightsLayer.clearLayers();

  const airports = new Map(); // iata -> { lat, lon, label, count }
  flightsData.forEach((f) => {
    for (const side of ["origin", "dest"]) {
      const iata = f[`${side}_iata`];
      const entry = airports.get(iata) || {
        lat: f[`${side}_lat`],
        lon: f[`${side}_lon`],
        label: `${iata} — ${f[`${side}_city`]}`,
        count: 0,
      };
      entry.count += 1;
      airports.set(iata, entry);
    }

    L.geodesic(
      [[[f.origin_lat, f.origin_lon], [f.dest_lat, f.dest_lon]]],
      { color: "#3b82f6", weight: 1.6, opacity: 0.75 }
    ).addTo(flightsLayer);
  });

  airports.forEach(({ lat, lon, label, count }) => {
    const radius = Math.min(3 + count * 0.6, 8);
    L.circleMarker([lat, lon], {
      radius,
      color: "#60a5fa",
      fillColor: "#3b82f6",
      fillOpacity: 0.85,
      weight: 1.5,
    })
      .bindTooltip(element("span", null, `${label} (${count} flight${count !== 1 ? "s" : ""})`))
      .addTo(flightsLayer);
  });
}

/* ---------- Flights data ---------- */
async function loadFlights() {
  const res = await fetch(`${API}/flights`);
  flightsData = await res.json();
  renderFlights();
  drawFlights();
  updateYearFilter();
}

function renderFlights() {
  const container = document.getElementById("flights-list");
  const yearFilter = document.getElementById("year-filter").value;
  const filtered = yearFilter
    ? flightsData.filter((f) => f.date.startsWith(yearFilter))
    : flightsData;

  if (filtered.length === 0) {
    const empty = element("div", "empty");
    empty.append("No flights yet. Click ", element("strong", null, "+ Add Flight"), " to log your first one.");
    container.replaceChildren(empty);
    return;
  }

  const cards = document.createDocumentFragment();
  for (const f of filtered) {
    const miles = Math.round(f.distance_nm * 1.15078).toLocaleString();
    const parts = [
      f.airline && `${f.airline}${f.flight_number ? " " + f.flight_number : ""}`,
      `${miles} mi`,
      formatDuration(f.duration_minutes),
      f.aircraft,
      f.travel_class,
    ].filter(Boolean);
    const card = element("div", "flight-card");
    const main = element("div", "flight-main");
    const detail = element("div", "flight-detail");
    const route = element("div", "flight-route");
    route.append(f.origin_iata, element("span", "arrow", "→"), f.dest_iata, " ",
      element("span", "flight-cities", `${f.origin_city ?? ""} → ${f.dest_city ?? ""}`));
    detail.append(route, element("div", "flight-info", parts.join(" · ")));
    main.append(airlineLogo(f.airline_iata, f.airline), detail);

    const actions = element("div", "flight-actions");
    for (const [action, symbol, handler] of [["edit", "✎", startEdit], ["delete", "✕", deleteFlight]]) {
      const button = element("button", `flight-${action}`, symbol);
      button.title = action === "edit" ? "Edit flight" : "Delete flight";
      button.dataset.id = f.id;
      button.addEventListener("click", () => handler(Number(button.dataset.id)));
      actions.append(button);
    }
    card.append(element("div", "flight-date", f.date), main, actions);
    cards.append(card);
  }
  container.replaceChildren(cards);
}

function formatDuration(min) {
  if (!min) return "";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Build the airline-logo slot for a flight card.
 * Uses the pics.avs.io CDN (free, no auth). If the image fails to load
 * (airline not in their catalog, offline, etc.) we fall back to a colored
 * initial badge — `onerror` swaps the img for the sibling fallback.
 */
function airlineLogo(iata, airlineName) {
  const initials = initialsFor(airlineName || iata || "?");
  const bg = colorFor(iata || airlineName || "?");
  const fallback = element("div", "logo-fallback", initials);
  fallback.style.background = bg;
  fallback.setAttribute("aria-label", airlineName || iata || "Unknown");
  const slot = element("div", "logo-slot");
  if (iata) {
    const img = element("img", "logo-img");
    img.alt = airlineName || iata;
    img.loading = "lazy";
    img.addEventListener("error", () => img.remove());
    img.src = `https://pics.avs.io/100/30/${encodeURIComponent(iata)}@2x.png`;
    slot.append(img);
  }
  slot.append(fallback);
  return slot;
}

function initialsFor(name) {
  // Take up to two word-initials, or the first two chars if single word
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

function colorFor(key) {
  // Deterministic pastel-ish color from a string — stable per airline/IATA
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  const hue = Math.abs(h) % 360;
  return `hsl(${hue}, 55%, 35%)`;
}

function updateYearFilter() {
  const years = [...new Set(flightsData.map((f) => f.date.slice(0, 4)))]
    .sort()
    .reverse();
  const sel = document.getElementById("year-filter");
  const current = sel.value;
  sel.replaceChildren(new Option("All years", ""));
  for (const year of years) sel.append(new Option(year, year));
  sel.value = current;
  sel.onchange = renderFlights;
}

async function deleteFlight(id) {
  if (!confirm("Delete this flight?")) return;
  const res = await fetch(`${API}/flights/${id}`, { method: "DELETE" });
  if (res.ok) {
    await loadFlights();
  } else {
    alert("Failed to delete flight.");
  }
}

/* ---------- Add / edit flight form ---------- */
function initForm() {
  const form = document.getElementById("add-flight-form");
  const cancelBtn = document.getElementById("cancel-edit");

  // Default date to today
  form.querySelector('input[name="date"]').value = new Date()
    .toISOString()
    .slice(0, 10);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const data = Object.fromEntries(fd.entries());
    if (!data.origin_iata || !data.dest_iata) {
      alert("Please pick both airports from the suggestion list.");
      return;
    }
    // Strip empty strings; coerce duration to int or drop it
    const editingId = data.id;
    delete data.id;
    for (const k of Object.keys(data)) {
      if (data[k] === "") delete data[k];
    }
    if (data.duration_minutes) {
      data.duration_minutes = parseInt(data.duration_minutes, 10);
    }

    const url = editingId ? `${API}/flights/${editingId}` : `${API}/flights`;
    const method = editingId ? "PUT" : "POST";
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    if (res.ok) {
      resetForm();
      await loadFlights();
      switchView("flights");
    } else {
      const err = await res.json().catch(() => ({}));
      alert("Error: " + (err.detail || "Could not save flight"));
    }
  });

  cancelBtn.addEventListener("click", () => {
    resetForm();
    switchView("flights");
  });
}

function resetForm() {
  const form = document.getElementById("add-flight-form");
  form.reset();
  document.getElementById("flight-id").value = "";
  document.getElementById("origin-search").value = "";
  document.getElementById("dest-search").value = "";
  document.getElementById("origin-iata").value = "";
  document.getElementById("dest-iata").value = "";
  document.getElementById("airline-search").value = "";
  document.getElementById("airline-name").value = "";
  document.getElementById("airline-iata").value = "";
  form.querySelector('input[name="date"]').value = new Date()
    .toISOString()
    .slice(0, 10);
  document.getElementById("add-form-title").textContent = "Add Flight";
  document.getElementById("form-submit").textContent = "Save Flight";
  document.getElementById("cancel-edit").hidden = true;
}

function startEdit(id) {
  const f = flightsData.find((x) => x.id === id);
  if (!f) return;
  const form = document.getElementById("add-flight-form");

  document.getElementById("flight-id").value = f.id;
  form.elements.date.value = f.date;
  form.elements.flight_number.value = f.flight_number || "";
  form.elements.aircraft.value = f.aircraft || "";
  form.elements.seat.value = f.seat || "";
  form.elements.travel_class.value = f.travel_class || "";
  form.elements.duration_minutes.value = f.duration_minutes || "";
  form.elements.notes.value = f.notes || "";

  // Airline autocomplete — prefill visible + both hidden inputs
  const airlineLabel = f.airline_iata
    ? `${f.airline_iata} — ${f.airline || ""}`
    : (f.airline || "");
  document.getElementById("airline-search").value = airlineLabel;
  document.getElementById("airline-name").value = f.airline || "";
  document.getElementById("airline-iata").value = f.airline_iata || "";

  document.getElementById("origin-search").value =
    `${f.origin_iata} — ${f.origin_city}, ${f.origin_country}`;
  document.getElementById("origin-iata").value = f.origin_iata;
  document.getElementById("dest-search").value =
    `${f.dest_iata} — ${f.dest_city}, ${f.dest_country}`;
  document.getElementById("dest-iata").value = f.dest_iata;

  document.getElementById("add-form-title").textContent = `Edit Flight ${f.origin_iata} → ${f.dest_iata}`;
  document.getElementById("form-submit").textContent = "Update Flight";
  document.getElementById("cancel-edit").hidden = false;
  switchView("add");
}

/* ---------- Generic autocomplete ---------- */
// Used for both airport pickers and the airline picker. Options:
//   searchId         - id of the visible <input type="text">
//   suggestionsId    - id of the .suggestions div
//   searchUrl        - API endpoint returning a JSON array of items
//   hiddenFields     - map of { hiddenInputId: keyInApiResponse }
//                      (on pick, each hidden input is set from that key)
//   renderItem       - (item) => DOM element for one suggestion; each
//                      suggestion element MUST have data-label (text shown
//                      in the input after pick) and data-values (JSON map
//                      with keys matching hiddenFields values)
//   allowFreeText    - if true, the user is allowed to type free text that
//                      doesn't match any suggestion; the value is written
//                      into `freeTextHiddenField` as-is, with the code
//                      hidden field left blank
//   freeTextHiddenField - id of the hidden input to fill when allowFreeText
function initAutocomplete({
  searchId, suggestionsId, searchUrl, hiddenFields,
  renderItem, allowFreeText = false, freeTextHiddenField = null,
}) {
  const input = document.getElementById(searchId);
  const sugBox = document.getElementById(suggestionsId);
  const hiddenIds = Object.keys(hiddenFields);
  let debounce;

  function clearHidden() {
    hiddenIds.forEach((id) => { document.getElementById(id).value = ""; });
  }

  input.addEventListener("input", () => {
    clearHidden();
    if (allowFreeText && freeTextHiddenField) {
      // carry the user's free-text forward in case they don't pick a suggestion
      document.getElementById(freeTextHiddenField).value = input.value;
    }
    clearTimeout(debounce);
    const q = input.value.trim();
    if (q.length < 2) {
      sugBox.classList.remove("open");
      sugBox.replaceChildren();
      return;
    }
    debounce = setTimeout(async () => {
      const res = await fetch(`${searchUrl}?q=${encodeURIComponent(q)}`);
      const items = await res.json();
      if (!Array.isArray(items) || items.length === 0) {
        sugBox.classList.remove("open");
        return;
      }
      sugBox.replaceChildren(...items.map(renderItem));
      sugBox.classList.add("open");
      sugBox.querySelectorAll(".suggestion").forEach((el) => {
        el.addEventListener("click", () => {
          input.value = el.dataset.label;
          const values = JSON.parse(el.dataset.values);
          for (const [hiddenId, key] of Object.entries(hiddenFields)) {
            document.getElementById(hiddenId).value = values[key] ?? "";
          }
          sugBox.classList.remove("open");
        });
      });
    }, 200);
  });

  document.addEventListener("click", (e) => {
    if (!input.contains(e.target) && !sugBox.contains(e.target)) {
      sugBox.classList.remove("open");
    }
  });
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* ---------- Stats ---------- */
async function loadStats() {
  const res = await fetch(`${API}/stats`);
  const s = await res.json();
  const grid = document.getElementById("stats-grid");

  const cards = document.createDocumentFragment();
  function card(label) {
    const node = element("div", "stat-card");
    node.append(element("div", "stat-label", label));
    cards.append(node);
    return node;
  }
  function metric(label, value, sub, fontSize) {
    const node = card(label);
    const number = element("div", "stat-value", value);
    if (fontSize) {
      number.style.fontSize = fontSize;
      number.style.fontFamily = "ui-monospace, monospace";
    }
    node.append(number);
    if (sub != null) node.append(element("div", "stat-sub", sub));
  }
  function breakdown(label, rows) {
    const node = card(label);
    node.style.gridColumn = "span 2";
    for (const [name, summary] of rows) {
      const row = element("div", "airline-row");
      const count = element("span", null, summary);
      count.style.color = "var(--muted)";
      row.append(element("span", null, name), count);
      node.append(row);
    }
  }

  metric("Total Flights", s.flight_count);
  metric("Miles Flown", Math.round(s.total_miles).toLocaleString(),
    `${Math.round(s.total_kilometers).toLocaleString()} km · ${Math.round(s.total_nautical_miles).toLocaleString()} nm`);
  metric("Time in Air", s.total_hours.toFixed(1), "hours");
  metric("Airports Visited", s.airports_visited);
  if (s.longest_flight) {
    const lf = s.longest_flight;
    const miles = Math.round(lf.distance_nm * 1.15078).toLocaleString();
    metric("Longest Flight", `${lf.origin_iata} → ${lf.dest_iata}`,
      `${miles} mi · ${lf.origin_city ?? ""} to ${lf.dest_city ?? ""}`, "1.4rem");
  }
  if (s.top_route) {
    const r = s.top_route;
    metric("Most-Flown Route", `${r.a} ↔ ${r.b}`, `${r.count} flights (both directions)`, "1.4rem");
  }
  if (s.top_airport) {
    const a = s.top_airport;
    metric("Most-Visited Airport", a.iata, `${a.city ?? ""} · ${a.count} visits`, "1.6rem");
  }
  if (s.top_airlines && s.top_airlines.length > 0) {
    breakdown("Top Airlines", s.top_airlines.map((a) =>
      [a.airline, `${a.count} flight${a.count !== 1 ? "s" : ""}`]));
  }
  if (s.by_year && s.by_year.length > 1) {
    breakdown("By Year", s.by_year.map((y) =>
      [y.year, `${y.flights} flights · ${Math.round(y.miles).toLocaleString()} mi · ${y.hours}h`]));
  }
  grid.replaceChildren(cards);
}

// United import: keep edits and selection across review pages. Only Commit writes.
document.addEventListener("DOMContentLoaded", () => {
  const el = id => document.getElementById("import-" + id);
  let preview, page = 0, busy = false, pending = null, mode = "csv";
  const choices = new Map();
  const message = text => { el("message").textContent = text; };
  const human = value => String(value || "").replaceAll("_", " ");
  
  // Bind file/drop handlers for both modes
  function bindHandlers() {
    const csvFile = el("file"), pdfFile = el("file-pdf");
    const csvDrop = el("drop"), pdfDrop = el("drop-pdf");
    if (mode === "csv") {
      csvFile.onchange = e => upload(e.target.files[0]);
      csvDrop.ondragover = e => { e.preventDefault(); csvDrop.classList.add("dragging"); };
      csvDrop.ondragleave = () => csvDrop.classList.remove("dragging");
      csvDrop.ondrop = e => { e.preventDefault(); csvDrop.classList.remove("dragging"); upload(e.dataTransfer.files[0]); };
      pdfFile.onchange = null; pdfDrop.ondragover = null; pdfDrop.ondragleave = null; pdfDrop.ondrop = null;
    } else {
      pdfFile.onchange = e => upload(e.target.files[0]);
      pdfDrop.ondragover = e => { e.preventDefault(); pdfDrop.classList.add("dragging"); };
      pdfDrop.ondragleave = () => pdfDrop.classList.remove("dragging");
      pdfDrop.ondrop = e => { e.preventDefault(); pdfDrop.classList.remove("dragging"); upload(e.dataTransfer.files[0]); };
      csvFile.onchange = null; csvDrop.ondragover = null; csvDrop.ondragleave = null; csvDrop.ondrop = null;
    }
  }
  
  // Mode switch
  document.querySelectorAll(".import-mode-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".import-mode-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      mode = btn.dataset.mode;
      // Show/hide appropriate upload areas
      el("drop").hidden = mode === "pdf";
      el("drop-pdf").hidden = mode === "csv";
      el("csv-help").hidden = mode === "pdf";
      el("pdf-help").hidden = mode === "csv";
      reset();
      bindHandlers();
    });
  });
  
  function reset() {
    preview = pending = null; el("rows").inert = false; choices.clear(); page = 0;
    el("upload").hidden = false; el("review").hidden = el("result").hidden = true;
    el("file").value = el("file-pdf").value = el("filter").value = "";
    el("rows").replaceChildren();
    el("receipt").replaceChildren(); message("");
  }
  async function request(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error = new Error(typeof data.detail === "string" ? data.detail : "Request failed (" + response.status + ")");
      error.status = response.status; throw error;
    }
    return response.json();
  }
  async function upload(file) {
    if (busy || !file) return;
    if (file.size > 5 * 1024 * 1024) { message("File exceeds 5 MiB."); return; }
    busy = true;
    if (mode === "csv") el("file").disabled = true;
    else el("file-pdf").disabled = true;
    message(mode === "csv" ? "Reading CSV…" : "Reading PDF…");
    const form = new FormData(); form.append("file", file);
    try {
      const apiPath = mode === "csv" ? "/import/united" : "/import/united-itinerary";
      preview = await request(API + apiPath, {method: "POST", body: form});
      for (const r of preview.rows) if (r.flight)
        choices.set(r.row, {include: r.status === "ready", edits: {}, distance_source: "route"});
      el("upload").hidden = true; el("review").hidden = false;
      const s = preview.summary;
      message(s.ready + " ready · " + s.skipped + " skipped · " + s.errors + " errors");
      render();
    } catch (err) { message(err.message); }
    finally {
      busy = false;
      if (mode === "csv") el("file").disabled = false; else el("file-pdf").disabled = false;
      if (mode === "csv") el("file").value = ""; else el("file-pdf").value = "";
    }
  }
  function count() {
    const n = [...choices.values()].filter(c => c.include).length;
    el("commit").disabled = !n;
    el("commit").textContent = "Import " + n + " selected flight" + (n === 1 ? "" : "s");
  }
  function render() {
    const rows = preview.rows.filter(r => !el("filter").value || r.status === el("filter").value);
    const pages = Math.max(1, Math.ceil(rows.length / 50));
    el("prev").disabled = page === 0; el("next").disabled = page + 1 >= pages;
    el("page").textContent = (page + 1) + " / " + pages;
    const tbody = el("rows"); tbody.replaceChildren();
    for (const r of rows.slice(page * 50, (page + 1) * 50)) {
      const tr = element("tr"); tbody.append(tr);
      const cell = value => { const td = element("td", "", value); tr.append(td); return td; };
      const include = cell(), c = choices.get(r.row), f = {...r.flight, ...c?.edits};
      let box;
      if (c) {
        box = element("input"); box.type = "checkbox"; box.checked = c.include;
        box.setAttribute("aria-label", "Include row " + r.row);
        box.disabled = r.status === "error" && !Object.keys(c.edits).length;
        box.onchange = () => { c.include = box.checked; count(); }; include.append(box);
      }
      cell(r.row); const day = cell(f.date); const flight = cell(); const route = cell();
      const nm = cell();
      function projection() {
        day.textContent = f.date || "—";
        flight.textContent = r.flight ? f.airline_iata + " " + f.flight_number : "—";
        route.textContent = r.flight ? f.origin_iata + " → " + f.dest_iata : "—";
        const changedRoute = f.origin_iata !== r.flight?.origin_iata || f.dest_iata !== r.flight?.dest_iata;
        let d = changedRoute ? null : r.route_distance_nm;
        if (mode === "csv" && c && c.distance_source === "confirmed_statute_miles") {
          d = r.source_miles * 0.868976;
        }
        nm.textContent = d == null ? "—" : Math.round(d).toLocaleString();
      }
      projection();
      const status = cell([r.status, human(r.reason), ...(r.warnings || []).filter(w => w !== r.reason).map(human)].filter(Boolean).join(" · "));
      if (!c) { if (r.description) status.append(element("p", "", r.description)); continue; }
      const details = element("details"); status.append(details);
      details.append(element("summary", "", "Review / edit"), element("p", "", r.description));
      for (const [key, label] of Object.entries({date:"Flight date", airline_iata:"Carrier", flight_number:"Number", origin_iata:"From", dest_iata:"To"})) {
        const wrap = element("label", "", label), input = element("input");
        input.type = key === "date" ? "date" : "text"; input.value = f[key] ?? "";
        input.oninput = () => {
          c.edits[key] = f[key] = input.value.trim().toUpperCase();
          box.disabled = false; projection();
        };
        wrap.append(input); details.append(wrap);
      }
      // Distance source is always "route" for PDF, no override UI
      if (mode === "csv" && r.source_miles > 0) {
        const wrap = element("label", "", "Distance"), select = element("select");
        select.add(new Option("Calculated route", "route"));
        select.add(new Option("I confirm these are statute miles (" + Math.round(r.source_miles * .868976) + " NM)", "confirmed_statute_miles"));
        select.value = c.distance_source;
        select.onchange = () => { c.distance_source = select.value; projection(); };
        wrap.append(select); details.append(wrap);
      }
    }
    count();
  }
  el("prev").onclick = () => { page--; render(); };
  el("next").onclick = () => { page++; render(); };
  el("filter").onchange = () => { page = 0; render(); };
  el("cancel").onclick = el("again").onclick = reset;
  el("flights").onclick = () => switchView("flights");
  el("commit").onclick = async () => {
    if (busy) return;
    busy = true; el("review").inert = true;
    const selected = [...choices].filter(([,c]) => c.include).map(([row,c]) => ({row, edits:c.edits, distance_source:c.distance_source}));
    pending ??= JSON.stringify({selected});
    try {
      const apiPath = mode === "csv" ? "/import/united/" + preview.preview_id : "/import/united-itinerary/" + preview.preview_id;
      const result = await request(API + apiPath + "/commit", {
        method:"POST", headers:{"Content-Type":"application/json"}, body:pending
      });
      const s = result.summary;
      message(s.imported + " imported · " + s.skipped + " skipped · " + s.errors + " errors");
      el("review").hidden = true; el("result").hidden = false;
      for (const r of result.rows) el("receipt").append(element("li", "", "Row " + r.row + ": " + r.status + (r.reason ? " — " + human(r.reason) : " (#" + r.flight_id + ")")));
      loadFlights();
    } catch (err) {
      if (err.status && err.status < 500) { pending = null; message(err.message); }
      else {
        message("Import outcome unconfirmed. Retry to retrieve the receipt for the same selection.");
        el("rows").inert = true; el("commit").textContent = "Retry same import";
      }
    } finally { busy = false; el("review").inert = false; if (!pending) el("rows").inert = false; }
  };
});
