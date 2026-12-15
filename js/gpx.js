// GPX 1.1 export: the route as a track (what Garmin, Strava, Komoot etc. import as a course),
// including any path it follows, plus a <wpt> for every waypoint that has a name.

const esc = (s) =>
  String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

const lon = (lng) => ((((lng + 180) % 360) + 360) % 360) - 180;

// `line` is the full route with `lineElevations` per point; `points` are the waypoints with
// `elevations`. Either elevation list may be null.
export function routeToGpx({ title, line, lineElevations, points, elevations, type, link }) {
  const name = esc(title || 'MapTracer route');
  const attrs = (p) => `lat="${p.lat.toFixed(6)}" lon="${lon(p.lng).toFixed(6)}"`;
  const eleTag = (e) => (e != null ? `<ele>${e.toFixed(1)}</ele>` : '');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="MapTracer" xmlns="http://www.topografix.com/GPX/1/1">',
    '  <metadata>',
    `    <name>${name}</name>`,
  ];
  if (link) lines.push(`    <link href="${esc(link)}"><text>Open in MapTracer</text></link>`);
  lines.push(`    <time>${new Date().toISOString()}</time>`, '  </metadata>');
  points.forEach((p, i) => {
    if (p.name) lines.push(`  <wpt ${attrs(p)}>${eleTag(elevations?.[i])}<name>${esc(p.name)}</name></wpt>`);
  });
  lines.push('  <trk>', `    <name>${name}</name>`);
  if (type) lines.push(`    <type>${esc(type)}</type>`);
  lines.push('    <trkseg>');
  line.forEach((p, i) => lines.push(`      <trkpt ${attrs(p)}>${eleTag(lineElevations?.[i])}</trkpt>`));
  lines.push('    </trkseg>', '  </trk>', '</gpx>', '');
  return lines.join('\n');
}
