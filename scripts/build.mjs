import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readdirSync} from 'node:fs';

const root = fileURLToPath(new URL('../', import.meta.url));
const build = spawnSync(process.execPath, [
  'node_modules/tailwindcss/lib/cli.js',
  '-i', 'public/tailwind.css', '-o', 'public/app.css',
  '--content', 'public/**/*.html,public/**/*.mjs', '--minify',
], {cwd: root, stdio: 'inherit', env: {...process.env, BROWSERSLIST_IGNORE_OLD_DATA: '1'}});
if (build.status !== 0) process.exit(build.status || 1);
for (const directory of ['src', 'public', 'scripts']) {
  for (const filename of readdirSync(new URL(`../${directory}/`, import.meta.url))) {
    if (!filename.endsWith('.mjs')) continue;
    const check = spawnSync(process.execPath, ['--check', `${directory}/${filename}`], {cwd: root, stdio: 'inherit'});
    if (check.status !== 0) process.exit(check.status || 1);
  }
}
