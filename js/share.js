// Addresses for sharing a route. A shared link adds ?share, which opens the route to look at rather
// than to edit; the route itself stays in the fragment, as in the editor's own address.

const SHARE_PARAM = 'share';

/** Whether the page at `url` was opened from a shared link. */
export function isShareUrl(url) {
  return new URL(url).searchParams.has(SHARE_PARAM);
}

/** The shared link for the route `hash` (without its #), on the page at `url`. */
export function viewLink(url, hash) {
  const u = new URL(url);
  return `${u.origin}${u.pathname}?${SHARE_PARAM}${hash ? `#${hash}` : ''}`;
}

/** The editor's address for the page at `url`: the same, without ?share. */
export function editLink(url) {
  const u = new URL(url);
  u.searchParams.delete(SHARE_PARAM);
  return u.href;
}

/**
 * A link to directions to `point` in the device's maps app: Apple Maps on an iPhone, iPad or Mac,
 * the default maps app on Android (through a geo: link, so Google Maps, Organic Maps, OsmAnd or
 * whichever is set), and Google Maps in the browser anywhere else. `label` names the place.
 */
export function directionsLink({ lat, lng }, label, userAgent = '') {
  const at = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  if (/iPhone|iPad|iPod|Macintosh/.test(userAgent)) return `https://maps.apple.com/?daddr=${at}`;
  if (/Android/.test(userAgent)) {
    const name = label.replace(/[()]/g, '').trim();
    return `geo:${at}?q=${at}${name ? `(${encodeURIComponent(name)})` : ''}`;
  }
  return `https://www.google.com/maps/dir/?api=1&destination=${at}`;
}
