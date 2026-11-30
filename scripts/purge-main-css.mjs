// One-time reduction of src/styles/main.css (the old Webflow export) with
// PurgeCSS. It rewrites main.css in place, dropping rules whose class/id
// selectors appear nowhere in the built site or the source. The result is
// committed and reviewed like any other change; nothing runs at build time.
//
// How to run (purgecss is deliberately not a project dependency):
//   npm run build                      # content scan reads dist/**/*.html
//   npm i --no-save purgecss@7
//   node scripts/purge-main-css.mjs    # writes src/styles/main.css
//   npm run build                      # then compare the pages visually
//
// It only removes, never restores: a Webflow class dropped here is gone, so
// new markup must not count on old Webflow classes still existing (check
// `git log -p src/styles/main.css` to recover one). Add any class that scripts
// add at runtime and that isn't written literally in src/ or public/js/ to
// SAFELIST below before re-running.
//
// First run (2026-11-30): 1,960 selectors removed, main.css 446 KB -> 170 KB;
// verified by diffing computed styles of every element on all 197 built pages
// at 1440 and 390 px, plus header dropdown, mobile menu, tabs and the cookie
// banner/preferences modal.
import fs from 'node:fs';
import path from 'node:path';
import { PurgeCSS } from 'purgecss';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const cssFile = path.join(root, 'src/styles/main.css');
if (!fs.existsSync(path.join(root, 'dist/index.html'))) {
  throw new Error('Run `npm run build` first: the purge scans dist/**/*.html.');
}

const css = fs.readFileSync(cssFile, 'utf8');

// Keep every element selector: list each type selector found in main.css as
// content, so PurgeCSS treats it as used.
const tagNames = new Set(
  [...css.matchAll(/(?:^|[\s,>+~(])([a-z][a-z0-9]*)(?=[\s.:[#,>+~){])/gm)].map((m) => m[1]),
);
// Keep every attribute selector (data-*, aria-*, [hidden], [type=...]).
const attrNames = [...new Set([...css.matchAll(/\[([a-zA-Z-]+)/g)].map((m) => m[1]))];

const SAFELIST = {
  standard: [
    /^w--/, // Webflow state classes toggled by Header.astro / BaseLayout.astro (w--open, w--current, w--tab-active, w--nav-*)
    /^w-mod-/, // Webflow html modifiers (w-mod-js, w-mod-touch)
    /^cc-/, /^cm__/, /^pm__/, /^cc_/, // vanilla-cookieconsent
    /^lty-/, /^lyt-/, // lite-youtube-embed
    /^plausible-event-/, // added by Analytics.astro
    /^clark-/, // Clark runtime / form scripts
    'recaptcha-hint', 'g-recaptcha', 'bf-caret', 'on', 'an',
  ],
  deep: [/^cc-main$/],
  greedy: [],
};

const [result] = await new PurgeCSS().purge({
  content: [
    `${root}/dist/**/*.html`,
    `${root}/dist/**/*.js`,
    `${root}/src/**/*.{astro,md,mdx,ts,js,html}`,
    `${root}/public/js/*.js`,
    { raw: [...tagNames].join(' '), extension: 'html' },
  ],
  css: [{ raw: css }],
  safelist: SAFELIST,
  dynamicAttributes: attrNames,
  // Keep @keyframes, @font-face and CSS variables even when unreferenced.
  keyframes: false,
  fontFace: false,
  variables: false,
  rejected: true,
});

// Drop @media blocks left empty after their rules were removed.
const out = result.css.replace(/@media[^{]+\{\s*\}\s*/g, '');
fs.writeFileSync(cssFile, out);
fs.writeFileSync(
  path.join(root, 'dist/purge-rejected.txt'),
  (result.rejected || []).join('\n') + '\n',
);
console.log(
  `main.css: ${css.length} -> ${out.length} bytes; ${result.rejected?.length ?? 0} selectors removed (list: dist/purge-rejected.txt)`,
);
