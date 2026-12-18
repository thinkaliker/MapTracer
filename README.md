# MapTracer

Draw your own route on OpenStreetMap, one waypoint at a time. Waypoints are joined in the order
you click them, either with straight lines, so you can measure exactly the line you have in mind,
or along OSM ways for walking, running, cycling or driving. You choose per route, and per segment.

**https://maptracer.app**

- **Draw**: click the map to add waypoints, drag them to move, and click or drag the dot halfway
  along a segment to insert one. Right-click a waypoint to delete it.
- **Edit the list**: the sidebar lists every waypoint with its distance from the start, the
  length of the leg and its elevation. Drag to reorder (or use ↑/↓ on the handle), rename, or
  delete. Reverse, close the loop and out-and-back are in the toolbar; undo/redo (Ctrl/⌘+Z) sit
  under the pencil on the map.
- **Follow paths, or don't**: switch on "Follow paths" and segments follow OSM ways for the
  chosen mode; the button beside each segment's length in the list flips just that segment back
  to a straight line (say, to cut across a field). Two routers, picked per route: FOSSGIS's public
  **OSRM** server, or **in-browser** routing that downloads the ways from Overpass and searches
  them in the page.
- **Detours start straight**: a segment that follows paths by default but whose path comes out
  much longer than the straight line (1.5× and at least 100 m longer, adjustable in Settings)
  usually means a crossing or path is missing from OpenStreetMap, so it's drawn straight and
  flagged. Click its badge to follow paths anyway; that choice sticks.
- **Walk, run, bike or car**: sets which ways a followed segment may use (walking and running
  prefer sidewalks and footpaths, cycling prefers cycleways and quiet roads, driving keeps to
  roads and one-way rules) and the moving-time estimate (see below). Running takes your speed,
  shown alongside as pace.
- **Measure**: distance along the route, ascent and descent, and moving time, in km/m or mi/ft.
- **Elevation profile**: hover it, or the route, to see distance, height and grade at any point.
- **Display options** (the Display menu above the profile, remembered in your browser): color the
  route on the map and in the profile by elevation (blue at its lowest point through green to red
  at its highest) or by distance (blue at the start to red at the finish), and show direction
  arrows, which tell overlapping or out-and-back stretches apart. Each half of each leg gets its
  own arrows, so none hides under a waypoint or midpoint handle.
- **Layers**: OpenStreetMap, OpenTopoMap, CyclOSM, Humanitarian and Esri satellite imagery, with
  optional Waymarked Trails hiking and cycling overlays. Tiles can be light, dark (the drawn styles
  inverted with their hues kept, so parks stay green and water blue) or follow the system setting.
- **My routes**: routes are saved in the browser. A route with a name saves itself with every
  change; **New route** (the + button at the top of the panel) asks about one that isn't saved yet,
  suggesting a name from what the page already knows, with no lookups of its own: a city named in
  its routed paths' OpenStreetMap data, the place you last searched for if the route is in it, or the
  street or trail it mostly follows, then the date ("Park Boulevard Walk", "Run on Dec 16"). The
  folder button lists saved routes, newest first, to open, duplicate or delete, and Export all /
  Import move them between browsers as one file. Opening a link or file doesn't save it until you
  change it, and viewing a shared link never does. Clearing browser data deletes saved routes, and
  Safari can delete them after 7 days without a visit unless MapTracer is on the home screen, so
  keep an export.
- **Share**: the page URL always holds the whole route. Copy it, bookmark it, or send it, or show
  it as a QR code (with the MapTracer logo and name in the middle) to open it on a phone.
- **Shared links open a view of the route**: Copy link, the QR codes and the link saved in a GPX
  file add `?share`, which opens the map, stats and elevation profile with editing off. The map
  pans and zooms, the start, finish and named waypoints are marked (a map button shows the rest),
  km/mi switches for that link only, and **Directions to start** opens Apple Maps on Apple devices,
  the default maps app on Android (a `geo:` link) or Google Maps elsewhere. **Edit this route**
  turns the page into the editor in place, keeping the paths and elevation already loaded. Viewing
  changes none of the viewer's own settings, nor the route the installed app reopens.
- **Export**: a PNG (landscape, square, portrait or story) with the map, route, stats and
  profile, framed Tight (a 100 ft border around the route), Close, Balanced or Wide, on light or
  dark tiles, with Normal, Large or Larger text (Larger enlarges the panel and the map's labels and
  route too, for images seen small on a phone), optionally colored by elevation or distance, with
  direction arrows, and with the link's QR code, plus a small MapTracer.app mark in the corner; or
  a GPX track for Garmin, Strava, Komoot and the like.
- **Open a GPX file** to edit it as a new route: use Open GPX in My routes or drop it on the page
  (or, with the app installed, open `.gpx` files with MapTracer). A recorded track is simplified (Douglas–Peucker)
  to the fewest waypoints that stay within a few meters of it, 2 m at first and looser only to
  keep it under about 250; a route is taken point for point; named `<wpt>` places near the line
  keep their names. Segments come in straight, so the shape is exact; switch any to follow paths.
  A GPX exported by MapTracer reopens exactly, from the link saved inside it.
- **Install it**: MapTracer is a PWA. Install it from the button in the panel (or your browser's
  Install / Add to Home Screen) and it opens offline and reopens the route you had last. Tiles,
  elevation and routing still need a connection. Installed with Chrome, it also opens MapTracer
  links: on Android, and on Windows, Mac and Linux from Chrome 139 (the app's settings can turn
  this off). A link loads in the app's open window rather than a new one (`launch_handler` in the
  manifest). iOS opens links in Safari whatever is installed. On Windows, Mac and Linux it opens
  links to the GitHub Pages copy too (below).
- **Map buttons**: + and − (hidden on touch screens, where pinching zooms) and Zoom to route; the
  pencil, with undo and redo under it; and your location.

## Client-side, with one small proxy

There is no account, and no API key is needed. The site is static files, and the route is encoded in the URL fragment (after the `#`), which browsers never send to a server.
Saved routes are those same codes, kept in the browser's `localStorage`.
A shared link's `?share` (before the `#`) only tells the page to open the route view-only.

Everything, including waypoints, which segments follow paths, names, title and settings, is
bit-packed into one code written in the URL-safe base64 alphabet (`A–Z a–z 0–9 - _`). For example:
`#IV-gTcY9ckWWMG4qoclWBf91H42qd…`. Settings are stored as indexes (walk 0, run 1, bike 2, car 3…)
and cost nothing when they're the defaults; coordinates are 1e-5° (about 1 m), the first in full and
each later one as a change from the one before, in an Exp-Golomb code tuned to the route; text uses
6 bits a character when it can. A 6-bit checksum means a cut-off or mangled link is refused rather
than loaded wrong. Routed paths aren't stored: whoever opens the link routes the segments again.
The full layout is at the top of [`js/codec.js`](js/codec.js). Links in the earlier readable
`#r=…&n=…&t=…` format still open.

The browser talks directly to these public services, except where noted:

| What | Service |
| --- | --- |
| Map tiles | OpenStreetMap, OpenTopoMap, CyclOSM, OSM France (HOT), Esri World Imagery, Waymarked Trails |
| Elevation | [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) on AWS Open Data (Terrarium PNGs, decoded in a canvas) |
| Place search | [Nominatim](https://nominatim.org), only when you press Enter in the search box, through the proxy |
| Routing (OSRM) | [FOSSGIS OSRM](https://routing.openstreetmap.de/about.html): free, keyless, non-commercial, at most 1 request a second, through the proxy, with its credit and a "fix the map" link shown while in use |
| Routing (in-browser) | OSM ways from Overpass, tried in order: [Private.coffee](https://overpass.private.coffee/) ([privacy](https://overpass.private.coffee/#privacy)), [dresel.systems](https://ovp.dresel.systems/) (North America and Europe), [NextGIS](https://docs.nextgis.com/docs_ngcom/source/services.html#overpass) and [FairwayMapper](https://www.fairwaymapper.com/api-access) if you add your key, then overpass-api.de (50 a day per browser) |

Elevation comes from a terrain model (SRTM, USGS 3DEP, GMTED and others), so it is approximate.
Ascent and descent ignore changes under 3 m to filter out model noise. Distances are measured
along the route: great-circle between points.

### Request proxy

Nominatim and FOSSGIS's OSRM each allow one request a second, and Nominatim counts every user of
an app together ([its policy](https://operations.osmfoundation.org/policies/nominatim/): also no
type-ahead search, no bulk or scheduled lookups, cached results, and the app must be able to
switch services on request). A browser can only pace itself, so both go through a small
Cloudflare Worker in [`proxy/`](proxy/) that queues them for everyone:

- One queue per service, in a Durable Object: first come, first served, one request at a time,
  each at least 1.1 s after the last. A request that would wait more than about 8 s is turned away
  at once (HTTP 503 with `Retry-After`), and the app says the service is busy.
- Answers are cached (OSRM a day, Nominatim a week), so the same search, or many people opening
  the same shared route, costs the service one request. Identical requests in the queue share one.
- One device may have 4 requests waiting and send 30 a minute to OSRM, 20 to Nominatim.
- Upstream, it identifies itself as `MapTracer (+https://maptracer.app)`, with the calling site
  as the referrer.
- Only pages from `https://maptracer.app` and `https://thinkaliker.github.io` may use it; other
  sites get a 403 with no CORS headers.
- Paths mirror the services' own (`/v1/osrm/routed-foot/route/v1/driving/…`,
  `/v1/nominatim/search?…`) and answers come back as the service sent them, marked with an
  `X-MapTracer-Proxy` header (`upstream`, `cache` or `proxy` for its own errors).
  `/v1/status` shows how many requests each queue holds.

Where the proxy can't be reached (say a network blocks workers.dev), or `PROXY_URL` in
[`js/upstream.js`](js/upstream.js) isn't set, the browser asks the services itself: one request
every 2 s, shared by its tabs. It tries the proxy again after 10 minutes. Requests for segments
undone or moved before their turn are dropped. Overpass isn't proxied: its limits are per IP
address, which a proxy would pool, and keys you add stay in your browser.

**Deploy it** (Cloudflare, free plan):

1. **Workers & Pages → Create application → Workers → Import a repository**, pick this repo:
   - Worker name: `maptracer-proxy` (the `name` in `proxy/wrangler.toml`)
   - Root directory: `proxy`; build command: blank; deploy command: `npx wrangler deploy`
   - Build watch paths, include: `proxy/*`; untick **Enable Preview Builds**
2. Note its address, `https://maptracer-proxy.<your subdomain>.workers.dev`, and check
   `/v1/status` answers there.
3. Set `PROXY_URL` in `js/upstream.js` to that address and push.

**Locally:** `cd proxy && npm install && cp .dev.vars.example .dev.vars && npx wrangler dev`,
then set `PROXY_URL` to `http://127.0.0.1:8787`. `.dev.vars` can also point `UPSTREAM_OSRM` and
`UPSTREAM_NOMINATIM` at a test server.

### In-browser routing and your own keys

The in-browser router downloads every highway in about a 2 km square (z14 tile) around each
segment as a single Overpass query, builds a graph for the mode and runs A* on it, so segments
up to a few kilometers work best. Each downloaded area is kept for a week in the browser's Cache
Storage, so moving a waypoint nearby routes instantly. Walking costs favor sidewalks, whether
tagged on the road or drawn as their own footways; cycling favors cycleways, bike lanes and
quiet streets; driving uses typical road speeds (or 90% of `maxspeed`) and obeys one-way rules.

Public Overpass servers are often busy, so a server that fails is skipped for 5 minutes (doubling
up to an hour). If you have a NextGIS or FairwayMapper key, paste it in **Settings**: it's saved
only in that browser (never in a shared link), sent only to its own server in the request URL,
and there's a **Test** button to check it works from a web page. FairwayMapper's free tier is
2,000 queries a month, so the app stops at 1,800, counted per browser.

### Moving time

- **Walk**: [Tobler's hiking function](https://en.wikipedia.org/wiki/Tobler%27s_hiking_function)
  over the elevation profile: 5 km/h on the flat, faster on gentle descents, slower uphill.
- **Run**: the speed you set on the flat, slowed or sped up by hills in the same proportion as
  walking (so a climb that halves walking speed halves running speed too).
- **Bike**: the speed at which a steady 110 W recreational rider balances rolling resistance,
  gravity and drag on each grade: about 22 km/h on the flat, 4 km/h at worst, 40 km/h at most.
- **Car**: the router's travel time on segments that follow roads, 60 km/h on straight ones.

## Development

No build step. Serve the folder and open it:

```sh
python3 -m http.server 8000
node tools/test.mjs   # unit tests: codec, geometry, timing, routing, naming, saved routes, PWA file list, vendored libraries
```

Leaflet, [Basecoat](https://basecoatui.com) (the prebuilt CSS, plus its core, toast and dropdown
menu scripts) and [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (its ES
module) are vendored in `vendor/`, so the app needs no CDN and works offline. Basecoat styles the
controls; `css/style.css` sets the theme and lays out the map, list and profile.
`vendor/package.json` pins their versions, for Dependabot: on its pull requests,
`.github/workflows/vendor.yml` copies the new files in and runs the tests, then pushes the files to
the pull request. To change a version by hand, edit it there, then
`cd vendor && npm ci --ignore-scripts && npm run copy` (`tools/vendor.mjs` lists the files taken
from each package). The copy records each file's hash in `vendor/files.json`, and the tests fail if
a file no longer matches or a version was changed without copying.
Cloudflare Pages serves the `main` branch root at maptracer.app (build command
`node tools/stamp.mjs`, output directory `/`), with a redirect rule sending `www` to the apex.
GitHub Pages serves the same files at `thinkaliker.github.io/MapTracer/`, published by
`.github/workflows/pages.yml` (Settings → Pages → Source: GitHub Actions), for networks that block
`.app` addresses. Both run `tools/stamp.mjs`, which writes `version.json` with the commit being
deployed and its date; the last line of Help shows it, linked to the commit (run locally, there is
no `version.json` and Help leaves the line out). On the GitHub Pages copy, a banner at the
top of the panel points to maptracer.app with the open route. Browsers keep storage per address, so that copy has its own
saved routes and settings; the banner says to move routes with Export all and Import. Links
shared from the copy (copied, QR codes, images, GPX files) point to the copy, so they open on the
same networks; a switch in its banner points them to maptracer.app instead. maptracer.app's own
links always point to maptracer.app. Both
update on every push to `main`. Only maptracer.app can be installed (the page links the manifest
only there). Its manifest's `scope_extensions` claims `https://thinkaliker.github.io`, which
agrees in `/.well-known/web-app-origin-association` of the thinkaliker.github.io repo (scope
`/MapTracer/`), so the app installed with Chrome or Edge 139+ on a computer also opens
thinkaliker.github.io/MapTracer/ links; the copy, finding itself in the app's window, moves to
maptracer.app with the route. Android doesn't support this yet.
The service worker (`sw.js`) is network-first and checks each file with the server, so deploys
need no version bump whatever cache lifetime the host sets; if you add a file
the app needs offline, add it to its `SHELL` list (the tests check every entry exists).

## Credits

- Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL)
- Map styles: OpenStreetMap, [OpenTopoMap](https://opentopomap.org) (CC-BY-SA),
  [CyclOSM](https://www.cyclosm.org), and Humanitarian by [HOT](https://www.hotosm.org), hosted by
  [OSM France](https://openstreetmap.fr)
- Satellite imagery © Esri, Maxar, Earthstar Geographics and the GIS User Community
- Trail overlays © [Waymarked Trails](https://waymarkedtrails.org) (CC-BY-SA)
- Elevation from [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) by Mapzen, on AWS
  Open Data ([data sources](https://github.com/tilezen/joerd/blob/master/docs/attribution.md))
- Place search by [Nominatim](https://nominatim.org)
- Routing by the [FOSSGIS OSRM](https://routing.openstreetmap.de/about.html) server
- In-browser routing data from Overpass servers at [Private.coffee](https://overpass.private.coffee/),
  [dresel.systems](https://ovp.dresel.systems/) and [overpass-api.de](https://overpass-api.de), plus
  NextGIS and FairwayMapper with your key
- [Leaflet](https://leafletjs.com) (BSD-2-Clause), [Basecoat](https://basecoatui.com) (MIT),
  [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase (MIT) and
  icons adapted from [Lucide](https://lucide.dev) (ISC)
- QR Code is a registered trademark of DENSO WAVE INCORPORATED

Made by Adam (and AI). Contact: [hi@maptracer.app](mailto:hi@maptracer.app)
