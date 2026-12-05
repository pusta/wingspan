# One world on the Wingspan map

**Recommendation:** Disable horizontal tile repetition on both basemaps, constrain the camera to the projected world, and use the map container's dimensions to choose the lowest zoom without blank margins. These are three separate controls. Turning off `worldCopyJump` alone does not turn off tile wrapping. [Leaflet map options](https://leafletjs.com/reference.html#map-worldcopyjump) · [TileLayer.noWrap](https://leafletjs.com/reference.html#tilelayer-nowrap)

## Proposed changes to static/app.js (not applied)

In `initMap`, use these map options, retaining the initial center of [20, 0]:

```js
const world = L.latLngBounds([-85.05112878, -180], [85.05112878, 180]);
const options = {
  zoomControl: true,
  worldCopyJump: false,
  maxBounds: world,
  maxBoundsViscosity: 1,
};
```

Add **`noWrap: true` to each `L.tileLayer` options object** (keyed CARTO and no-key OSM). Keep their URLs, attribution, subdomains and maximum zoom of 10 unchanged. This is what ensures a tile never appears in a neighboring world, even if the camera temporarily goes out of bounds.

For a viewport filled with tiles, set the initial map `minZoom` to the following value, using the map element's measured width and height in CSS pixels. Set the starting zoom to `Math.max(2, minZoom)` to retain the current opening scale where possible.

```js
Math.min(10, Math.max(0, Math.ceil(Math.log2(Math.max(width, height) / 256))))
```

Recalculate from the actual container on resize (including orientation changes) and after the existing Map-tab `invalidateSize()`; skip zero-size measurements until visible. Use `map.setMinZoom(floor)`, then `map.panInsideBounds(world, { animate: false })` to correct an edge-centered view after a resize. Lowering the floor should permit zooming out, not automatically zoom the user out. This formula assumes the current default integer zooms, 256 CSS-pixel tiles and EPSG:3857 projection. A zoom-2 world is 1024 pixels square; a 1440-pixel-wide view needs at least zoom 3 to fill it. [Leaflet zoom levels](https://leafletjs.com/examples/zoom-levels/) · [Map methods](https://leafletjs.com/reference.html#map-setminzoom)

## Trade-offs

- Bounds are two [latitude, longitude] corners, not a flat four-number array. Longitude −180 to +180 specifies one canonical world, not permission for an extra wrap. Use Mercator's actual latitude limit rather than ±90: the poles are not representable in this projection. [Leaflet 1.9.4 projection](https://github.com/Leaflet/Leaflet/blob/v1.9.4/src/geo/projection/Projection.SphericalMercator.js)
- Bounds restrict navigation; viscosity controls dragging against those bounds. At 0 an overshoot can snap back; intermediate values resist dragging; 1 gives a firm stop rather than exposing blank space and bouncing back. Neither setting controls tile repetition. [Leaflet bounds and viscosity](https://leafletjs.com/reference.html#map-maxboundsviscosity)
- A fixed minimum of 2 is simpler but cannot guarantee coverage on desktop. Conversely, a responsive floor can crop part of the world at the widest overview. A nonsquare viewport cannot both show the whole square projection and be filled by it without distortion. If a complete world overview is more important, omit the responsive floor and accept centered blank margins; keep the tile and pan settings.

## Flight paths and acceptance checks

The app pins Leaflet 1.9.4 and Leaflet.Geodesic 2.7.1 in `static/index.html`. Leave `drawFlights()`, its airport circle markers and geodesic options unchanged. The plugin's default `wrap: true` splits a crossing at the dateline; this is desirable, despite the opposite-sounding raster option. On an Anchorage → eastern Russia flight crossing ±180°, expect two segments ending at opposite edges, not a line across Eurasia or a continuous arc into an invisible neighboring world. Do not shift endpoint longitude by 360°. [Leaflet.Geodesic line options](https://github.com/henrythasler/Leaflet.Geodesic#line-options)

Before shipping, exercise both configuration paths: zoom fully out on phone and wide desktop; drag to all four edges; resize while at an edge; switch away from Map and back. Check for repeated continents, settled blank margins or a jump across the date line. On each provider inspect a domestic route and an Alaska–Russia crossing in both directions; pan to each endpoint and verify its marker and tooltip. This is a source review of the existing app and library behavior, not a browser-tested implementation.
