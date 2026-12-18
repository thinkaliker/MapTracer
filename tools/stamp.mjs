// Writes version.json: the commit this copy of the site was built from, and its date, for Help to
// show. The hosts run it as they deploy: Cloudflare Pages as its build command, GitHub Pages in
// .github/workflows/pages.yml. It isn't committed (see .gitignore), so run locally, Help shows no
// version. A missing commit only skips the file: a deploy shouldn't fail over a label.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const git = (...args) => {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};

/** { commit, date? } from the host's variables, or git; null if there's no commit to name. */
export function stamp(env = process.env) {
  const commit = env.CF_PAGES_COMMIT_SHA || env.GITHUB_SHA || git('rev-parse', 'HEAD');
  if (!/^[0-9a-f]{40}$/.test(commit)) return null;
  const date = git('log', '-1', '--format=%cI', commit);
  return date ? { commit, date } : { commit };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const info = stamp();
  if (info) {
    writeFileSync(new URL('../version.json', import.meta.url), `${JSON.stringify(info)}\n`);
    console.log(`version.json: ${info.commit}${info.date ? `, ${info.date}` : ''}`);
  } else {
    console.warn('No commit found, so no version.json: Help will show no version.');
  }
}
