// Copies the libraries pinned in vendor/package.json from vendor/node_modules into vendor/, and
// records each copied file's SHA-256 in vendor/files.json so the tests can tell a stale or
// hand-edited copy. After changing a version there:
//   cd vendor && npm ci --ignore-scripts && npm run copy
// On Dependabot's pull requests, .github/workflows/vendor.yml does this for you.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Each package's files: where they go in vendor/, and where they are in the package.
// vendor/qrcode-generator/LICENSE isn't in its npm package, so it is kept by hand.
export const FILES = {
  'basecoat-css': {
    'basecoat/basecoat.cdn.min.css': 'dist/basecoat.cdn.min.css',
    'basecoat/basecoat.min.js': 'dist/js/basecoat.min.js',
    'basecoat/dropdown-menu.min.js': 'dist/js/dropdown-menu.min.js',
    'basecoat/toast.min.js': 'dist/js/toast.min.js',
    'basecoat/LICENSE.md': 'LICENSE.md',
  },
  leaflet: {
    'leaflet/leaflet.js': 'dist/leaflet.js',
    'leaflet/leaflet.css': 'dist/leaflet.css',
    'leaflet/images/layers.png': 'dist/images/layers.png',
    'leaflet/images/layers-2x.png': 'dist/images/layers-2x.png',
    'leaflet/images/marker-icon.png': 'dist/images/marker-icon.png',
    'leaflet/images/marker-icon-2x.png': 'dist/images/marker-icon-2x.png',
    'leaflet/images/marker-shadow.png': 'dist/images/marker-shadow.png',
    'leaflet/LICENSE': 'LICENSE',
  },
  'qrcode-generator': {
    'qrcode-generator/qrcode.mjs': 'dist/qrcode.mjs',
  },
};

export const sha256 = (url) => createHash('sha256').update(readFileSync(url)).digest('hex');

const vendor = new URL('../vendor/', import.meta.url);
const json = (url) => JSON.parse(readFileSync(url, 'utf8'));

function copy() {
  const pins = json(new URL('package.json', vendor)).dependencies;
  const missing = Object.keys(pins).filter((name) => !FILES[name]);
  if (missing.length) throw new Error(`Add ${missing.join(', ')} to FILES in tools/vendor.mjs`);
  const record = {};
  for (const [name, files] of Object.entries(FILES)) {
    const pkg = new URL(`node_modules/${name}/`, vendor);
    const { version } = existsSync(pkg) ? json(new URL('package.json', pkg)) : {};
    if (version !== pins[name]) {
      const found = version ? `${name} ${version} is installed` : `${name} isn't installed`;
      throw new Error(`${found} but ${pins[name]} is pinned: run npm ci --ignore-scripts in vendor/`);
    }
    record[name] = { version, files: {} };
    for (const [to, from] of Object.entries(files)) {
      const dest = new URL(to, vendor);
      mkdirSync(new URL('.', dest), { recursive: true });
      copyFileSync(new URL(from, pkg), dest);
      record[name].files[to] = sha256(dest);
    }
    console.log(`${name} ${version}: ${Object.keys(files).length} files`);
  }
  writeFileSync(new URL('files.json', vendor), `${JSON.stringify(record, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) copy();
