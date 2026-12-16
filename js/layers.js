// Map layers. Every server here is keyless and sends CORS headers, which the image
// export needs: tiles drawn onto a canvas must be CORS-clean for it to be saved.

const OSM = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

export const LAYERS = {
  osm: {
    name: 'OpenStreetMap',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxNativeZoom: 19,
    attribution: OSM,
    credit: '© OpenStreetMap contributors',
  },
  topo: {
    name: 'OpenTopoMap',
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    subdomains: 'abc',
    maxNativeZoom: 17,
    attribution: `${OSM}, SRTM | Style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)`,
    credit: '© OpenStreetMap contributors, SRTM · Style © OpenTopoMap (CC-BY-SA)',
  },
  cyclosm: {
    name: 'CyclOSM',
    url: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png',
    subdomains: 'abc',
    maxNativeZoom: 20,
    attribution: `<a href="https://www.cyclosm.org">CyclOSM</a> | ${OSM}`,
    credit: '© OpenStreetMap contributors · Style © CyclOSM',
  },
  hot: {
    name: 'Humanitarian',
    url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png',
    subdomains: 'abc',
    maxNativeZoom: 19,
    attribution: `${OSM}, style by <a href="https://www.hotosm.org">HOT</a>, hosted by <a href="https://openstreetmap.fr">OSM France</a>`,
    credit: '© OpenStreetMap contributors · Style © HOT, OSM France',
  },
  sat: {
    name: 'Satellite (Esri)',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maxNativeZoom: 18,
    attribution: 'Imagery &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    credit: 'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community',
  },
};

export const OVERLAYS = {
  hiking: {
    name: 'Hiking trails',
    url: 'https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png',
    maxNativeZoom: 18,
    attribution: 'Trails: &copy; <a href="https://hiking.waymarkedtrails.org">Waymarked Trails</a> (CC-BY-SA)',
    credit: 'Trails © Waymarked Trails',
  },
  cycling: {
    name: 'Cycling routes',
    url: 'https://tile.waymarkedtrails.org/cycling/{z}/{x}/{y}.png',
    maxNativeZoom: 18,
    attribution: 'Cycle routes: &copy; <a href="https://cycling.waymarkedtrails.org">Waymarked Trails</a> (CC-BY-SA)',
    credit: 'Cycle routes © Waymarked Trails',
  },
};

export const DEFAULT_LAYER = 'osm';

// Dark tiles: any drawn map style, inverted with its hues turned back round (so parks stay green
// and water blue), then softened a little. Imagery is left as it is, as are the trail overlays,
// whose colors mean something. The page applies this as a CSS filter; the image export draws with it.
export const DARK_TILES = 'invert(1) hue-rotate(180deg) brightness(0.95) contrast(0.9)';
export const darkable = (layer) => layer !== 'sat';

export function tileUrl(def, z, x, y) {
  const subs = def.subdomains || '';
  return def.url
    .replace('{s}', subs ? subs[(x + y) % subs.length] : '')
    .replace('{z}', z)
    .replace('{x}', x)
    .replace('{y}', y);
}
