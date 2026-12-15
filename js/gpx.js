// GPX 1.1 export: the route as a track (what Garmin, Strava, Komoot etc. import as a course),
// plus a <wpt> for every waypoint that has a name.

const esc = (s) =>
  String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

const lon = (lng) => ((((lng + 180) % 360) + 360) % 360) - 180;

export function routeToGpx({ title, points, elevations, link }) {
  const name = esc(title || 'MapTracer route');
  const attrs = (p) => `lat="${p.lat.toFixed(6)}" lon="${lon(p.lng).toFixed(6)}"`;
  const ele = (i) => (elevations?.[i] != null ? `<ele>${elevations[i].toFixed(1)}</ele>` : '');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="MapTracer" xmlns="http://www.topografix.com/GPX/1/1">',
    '  <metadata>',
    `    <name>${name}</name>`,
  ];
  if (link) lines.push(`    <link href="${esc(link)}"><text>Open in MapTracer</text></link>`);
  lines.push(`    <time>${new Date().toISOString()}</time>`, '  </metadata>');
  points.forEach((p, i) => {
    if (p.name) lines.push(`  <wpt ${attrs(p)}>${ele(i)}<name>${esc(p.name)}</name></wpt>`);
  });
  lines.push('  <trk>', `    <name>${name}</name>`, '    <trkseg>');
  points.forEach((p, i) => lines.push(`      <trkpt ${attrs(p)}>${ele(i)}</trkpt>`));
  lines.push('    </trkseg>', '  </trk>', '</gpx>', '');
  return lines.join('\n');
}
