# MapTracer

Draw your own route on OpenStreetMap, one waypoint at a time. No snapping or route finding:
waypoints are joined with straight lines in the order you click them, so you can measure exactly
the line you have in mind.

**https://thinkaliker.github.io/MapTracer/**

- **Draw**: click the map to add waypoints, drag them to move, and click or drag the dot halfway
  along a segment to insert one. Right-click a waypoint to delete it.
- **Edit the list**: the sidebar lists every waypoint with its distance from the start, the
  length of the leg and its elevation. Drag to reorder (or use ↑/↓ on the handle), rename, or
  delete. Reverse, close the loop, out-and-back, and undo/redo (Ctrl/⌘+Z) are in the toolbar.
- **Measure**: total distance plus ascent and descent, in km/m or mi/ft.
- **Elevation profile**: hover it, or the route, to see distance, height and grade at any point.
- **Layers**: OpenStreetMap, OpenTopoMap, CyclOSM, Humanitarian and Esri satellite imagery, with
  optional Waymarked Trails hiking and cycling overlays.
- **Share**: the page URL always holds the whole route. Copy it, bookmark it, or send it.
- **Export**: a PNG (landscape, square, portrait or story) with the map, route, stats and
  profile, or a GPX track for Garmin, Strava, Komoot and the like.

## Entirely client-side

There is no server, account or API key. The site is static files, and the route is encoded in the
URL fragment (after the `#`), which browsers never send to a server.

```
#r=<waypoints>&n=<names>&t=<title>&u=km|mi&l=<layer>&o=<overlays>
```

`r` uses Google's [encoded polyline](https://developers.google.com/maps/documentation/utilities/polylinealgorithm)
algorithm at 1e-5° precision (about 1 m), written in the URL-safe base64 alphabet so nothing needs
escaping. A 20-waypoint route is roughly 150 characters. See [`js/codec.js`](js/codec.js).

The browser talks directly to these public services:

| What | Service |
| --- | --- |
| Map tiles | OpenStreetMap, OpenTopoMap, CyclOSM, OSM France (HOT), Esri World Imagery, Waymarked Trails |
| Elevation | [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) on AWS Open Data (Terrarium PNGs, decoded in a canvas) |
| Place search | [Nominatim](https://nominatim.org), only when you press Enter in the search box |

Elevation comes from a terrain model (SRTM, USGS 3DEP, GMTED and others), so it is approximate.
Ascent and descent ignore changes under 3 m to filter out model noise. Distances are great-circle
distances between waypoints.

## Development

No build step. Serve the folder and open it:

```sh
python3 -m http.server 8000
node tools/test.mjs   # unit tests for the codec and geometry
```

Leaflet 1.9.4 is vendored in `vendor/leaflet`. GitHub Pages serves the `main` branch root.

## Credits

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors. Map styles ©
OpenTopoMap (CC-BY-SA), CyclOSM, and the Humanitarian OpenStreetMap Team. Imagery © Esri, Maxar,
Earthstar Geographics, and the GIS User Community. Trail overlays © Waymarked Trails.
