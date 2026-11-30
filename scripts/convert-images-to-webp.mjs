#!/usr/bin/env node
/**
 * Convert PNG/JPEG images referenced by the site to WebP and point the
 * references at the .webp files.
 *
 *   node scripts/convert-images-to-webp.mjs            # convert + rewrite
 *   node scripts/convert-images-to-webp.mjs --dry-run  # report only
 *   node scripts/convert-images-to-webp.mjs --force    # regenerate existing .webp files
 *
 * Options: --quality=80  --max-width=1600  --min-saving=0.1 (skip if WebP is
 * not at least 10% smaller than the original).
 *
 * What it does:
 *  1. Scans the sources that end up in the built site (content markdown and
 *     frontmatter, .astro files, src/lib/*.ts, src/clark/*.html,
 *     public/js/*.js, src/styles/*.css) for /images/... .png/.jpg/.jpeg refs.
 *  2. Writes <name>.webp beside each original (resized to max width, never
 *     upscaled), or <name>-<ext>.webp when <name>.webp is taken by a
 *     different picture or a sibling PNG/JPEG shares the basename. The original PNG/JPEG stays on disk: other sites, search
 *     engines and old shares may hotlink it.
 *  3. Rewrites each reference to the .webp.
 *  4. og:image / twitter:image stay PNG/JPEG (LinkedIn and other scrapers
 *     handle WebP poorly): for a content entry whose `featured_image` is
 *     rewritten and which has no `og_image`, it adds `og_image` with the
 *     original path, because the layouts fall back to featured_image.
 *
 * Never touched: favicons, anything under /images/**\/og/, `og_image:`
 * frontmatter values, GIF/SVG files.
 */
import sharp from 'sharp';
import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, def) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? Number(a.split('=')[1]) : def;
};
const DRY_RUN = flag('dry-run');
const FORCE = flag('force');
const QUALITY = opt('quality', 80);
const MAX_WIDTH = opt('max-width', 1600);
const MIN_SAVING = opt('min-saving', 0.1);

// Refs that must stay PNG/JPEG.
const EXCLUDE = [
  /\/images\/ui\/Favicon_/i, // favicons / apple-touch-icon
  /\/og\//i, // link-preview images (og:image)
  /\$\{/, // template literals; not a real path
];

// Lines that set a share image: `og_image:` frontmatter, ogImage props,
// SITE_DEFAULT_OG_IMAGE, twitter:image, og:image meta tags.
const OG_PATTERN = String.raw`^.*(?:og_image|ogImage|OG_IMAGE|og:image|twitter:image|twitterImage).*$`;
const OG_LINE = new RegExp(OG_PATTERN, 'gm');
const OG_LINE_ONE = new RegExp(OG_PATTERN);

function walk(dir, filter, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, filter, out);
    else if (filter(p)) out.push(p);
  }
  return out;
}

const SOURCES = [
  ...walk(join(ROOT, 'src/content'), (p) => /\.(md|mdx)$/.test(p)),
  ...walk(join(ROOT, 'src'), (p) => p.endsWith('.astro')),
  ...walk(join(ROOT, 'src/lib'), (p) => p.endsWith('.ts')),
  ...walk(join(ROOT, 'src/clark'), (p) => p.endsWith('.html')),
  ...walk(join(ROOT, 'src/styles'), (p) => p.endsWith('.css')),
  ...walk(join(ROOT, 'public/js'), (p) => p.endsWith('.js')),
];

// Paths without whitespace (covers srcset lists), plus quoted paths that
// contain spaces (only accepted when the file actually exists).
const RE_PLAIN = /\/images\/[^"'`()<>\s]+?\.(?:png|jpe?g)(?![\w.])/gi;
// (macOS screenshot names contain U+202F, which \s matches.)
const RE_QUOTED = /(?<=["'(])\/images\/[^"'`()<>\n]{1,300}?\.(?:png|jpe?g)(?=["')])/gi;

function resolveFile(ref) {
  const raw = join(PUBLIC, ref);
  if (existsSync(raw)) return raw;
  try {
    const dec = join(PUBLIC, decodeURIComponent(ref));
    if (existsSync(dec)) return dec;
  } catch {}
  return null;
}

const toWebpRef = (ref, suffix = '.webp') => ref.replace(/\.(png|jpe?g)$/i, suffix);

// ---------- 1. collect refs ----------
const refs = new Map(); // ref -> { file, sources:Set }
const missing = new Map();
for (const src of SOURCES) {
  // Share images (og:image / twitter:image) stay PNG/JPEG on purpose.
  const text = readFileSync(src, 'utf8').replace(OG_LINE, '');
  const spaced = (text.match(RE_QUOTED) || []).filter((r) => /\s/.test(r) && resolveFile(r));
  const found = [...(text.match(RE_PLAIN) || []), ...spaced];
  for (const ref of found) {
    if (EXCLUDE.some((re) => re.test(ref))) continue;
    const file = resolveFile(ref);
    if (!file) {
      if (!missing.has(ref)) missing.set(ref, relative(ROOT, src));
      continue;
    }
    if (!refs.has(ref)) refs.set(ref, { file, sources: new Set() });
    refs.get(ref).sources.add(src);
  }
}

// ---------- 2. convert ----------
const accepted = new Map(); // ref -> webpRef
const skipped = [];
let bytesBefore = 0;
let bytesAfter = 0;
const done = new Map(); // file -> result (a file can have several ref spellings)

// Same picture? Compare tiny greyscale thumbnails flattened onto white, so
// lossy re-encoding and soft alpha edges don't count as a difference.
async function signature(file) {
  return sharp(file).flatten({ background: '#ffffff' }).resize(16, 16, { fit: 'fill' }).greyscale().raw().toBuffer();
}
async function samePicture(a, b) {
  const [x, y] = await Promise.all([signature(a), signature(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d += Math.abs(x[i] - y[i]);
  return d / x.length <= 12;
}

// Pick the .webp name for an original. <name>.webp only when nothing else can
// claim that name: no sibling PNG/JPEG with the same basename, and no existing
// <name>.webp that shows a different picture. Otherwise <name>-<ext>.webp.
// (Seven blog images were once swapped for unrelated pictures because
// proxyimage.jpeg and an older proxyimage.webp shared a basename.)
async function webpPathFor(file) {
  const m = file.match(/^(.*)\.(png|jpe?g)$/i);
  const [, base, ext] = m;
  const plain = `${base}.webp`;
  const siblings = ['png', 'jpg', 'jpeg', 'PNG', 'JPG', 'JPEG']
    .map((e) => `${base}.${e}`)
    .filter((f) => f !== file && existsSync(f));
  const clash = siblings.length > 0 || (existsSync(plain) && !(await samePicture(file, plain)));
  return clash ? `${base}-${ext.toLowerCase()}.webp` : plain;
}

async function convert(file) {
  if (done.has(file)) return done.get(file);
  const webpFile = await webpPathFor(file);
  const origSize = statSync(file).size;
  let webpSize;
  if (existsSync(webpFile) && !FORCE) {
    webpSize = statSync(webpFile).size;
  } else {
    const buf = await sharp(file)
      .rotate() // honour EXIF orientation
      .resize({ width: MAX_WIDTH, withoutEnlargement: true })
      .webp({ quality: QUALITY, effort: 6 })
      .toBuffer();
    webpSize = buf.length;
    if (!DRY_RUN && webpSize < origSize * (1 - MIN_SAVING)) writeFileSync(webpFile, buf);
  }
  const suffix = webpFile.slice(file.replace(/\.(png|jpe?g)$/i, '').length); // ".webp" or "-png.webp"
  const res = { origSize, webpSize, suffix, ok: webpSize < origSize * (1 - MIN_SAVING) };
  done.set(file, res);
  return res;
}

for (const [ref, { file }] of refs) {
  const r = await convert(file);
  if (r.ok) accepted.set(ref, toWebpRef(ref, r.suffix));
  else skipped.push([ref, r]);
}
for (const r of done.values()) {
  bytesBefore += r.origSize;
  bytesAfter += r.ok ? r.webpSize : r.origSize;
}

// ---------- 3. rewrite sources ----------
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const changedFiles = [];
const ogAdded = [];

for (const src of SOURCES) {
  const orig = readFileSync(src, 'utf8');
  let text = orig;

  // Frontmatter: keep og:image on the original before featured_image changes.
  if (/\.(md|mdx)$/.test(src)) {
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fm && !/^og_image\s*:/m.test(fm[1])) {
      const line = fm[1].match(/^featured_image\s*:\s*["']?([^"'\n]+?)["']?\s*$/m);
      if (line && accepted.has(line[1])) {
        const newFm = fm[1].replace(line[0], `${line[0]}\nog_image: "${line[1]}"`);
        text = text.replace(fm[1], newFm);
        ogAdded.push(relative(ROOT, src));
      }
    }
  }

  // Rewrite every accepted ref, except on og_image lines.
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (OG_LINE_ONE.test(lines[i])) continue;
    for (const [ref, webpRef] of accepted) {
      if (!lines[i].includes(ref)) continue;
      lines[i] = lines[i].replace(new RegExp(escapeRe(ref) + '(?![\\w.])', 'g'), webpRef);
    }
  }
  text = lines.join('\n');

  if (text !== orig) {
    changedFiles.push(relative(ROOT, src));
    if (!DRY_RUN) writeFileSync(src, text);
  }
}

// ---------- report ----------
const mb = (b) => (b / 1e6).toFixed(2) + ' MB';
console.log(`${DRY_RUN ? '[dry run] ' : ''}refs found: ${refs.size} (files: ${done.size})`);
console.log(`converted: ${[...done.values()].filter((r) => r.ok).length} files, ${mb(bytesBefore)} -> ${mb(bytesAfter)}`);
console.log(`source files rewritten: ${changedFiles.length}; og_image added: ${ogAdded.length}`);
if (skipped.length) {
  console.log(`skipped (WebP not >= ${MIN_SAVING * 100}% smaller):`);
  for (const [ref, r] of skipped) console.log(`  ${ref}  ${r.origSize} -> ${r.webpSize}`);
}
if (missing.size) {
  console.log('referenced but not found in public/:');
  for (const [ref, src] of missing) console.log(`  ${ref}  (${src})`);
}
