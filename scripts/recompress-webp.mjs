#!/usr/bin/env node
/**
 * Recompress existing WebP files in public/images/ in place (same path, same
 * filename), so no markup changes are needed.
 *
 *   npm run build && node scripts/recompress-webp.mjs --dry-run
 *   node scripts/recompress-webp.mjs
 *
 * Options: --quality=80  --effort=6  --min-saving=0.1
 *          --skip-list=<file>  (newline-separated public paths to leave alone,
 *                               e.g. files already produced by
 *                               convert-images-to-webp.mjs)
 *          --json=<file>       (write a per-file report)
 *
 * How the target width is chosen, from how each file is used in the BUILT
 * site (dist/, so run `npm run build` first):
 *  - Webflow srcset variants (`-p-500`, `-p-800`, ... `-p-3200`): never
 *    resized; the `w` descriptor in srcset must stay true.
 *  - A file listed in a srcset: never shrunk below the largest `w` descriptor
 *    declared for it (only capped to it when the file is wider).
 *  - An <img> without srcset: capped at 2x its CSS display width, but only
 *    when that width was measured in a browser and recorded in
 *    DISPLAY_WIDTH below. The `width` attribute is NOT trusted on its own:
 *    Webflow CSS often overrides it (e.g. solutions_insurance-experience-step
 *    has width="128" but renders at 405px).
 *  - Anything else (unmeasured, CSS background, meta tags, JS, ...): not
 *    resized, only re-encoded.
 *  The target is the largest requirement across all uses of the file.
 *
 * Skipped: files not referenced anywhere in dist/, animated WebP, files in the
 * skip list, and results that are not at least --min-saving smaller.
 * Alpha is preserved. Screenshots/UI images with small text get a higher
 * quality via QUALITY_OVERRIDES below.
 */
import sharp from 'sharp';
import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const DIST = join(ROOT, 'dist');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, def) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : def;
};
const DRY_RUN = flag('dry-run');
const QUALITY = Number(opt('quality', 80));
const EFFORT = Number(opt('effort', 6));
const MIN_SAVING = Number(opt('min-saving', 0.1));
const SKIP_LIST = opt('skip-list', null);
const JSON_OUT = opt('json', null);

// Always left alone.
const ALWAYS_SKIP = [/products_smart-learning_how-FormX\.webp$/];

// Images with small UI text that blur at the default quality.
// [pattern, quality]
const QUALITY_OVERRIDES = [];

// Largest CSS width (px) at which an <img> without srcset renders, measured
// with getBoundingClientRect() at 1440px and 390px viewports. Only these
// files are resized by the "2x display width" rule.
const DISPLAY_WIDTH = {
  '/images/pages/_logo_FormXai@4x.webp': 230, // /schedule-demo/
  '/images/pages/converter_medical_ocr_data-analytics@2x.webp': 576, // /tools/medical-receipt-converter/
  '/images/pages/solutions_insurance-icon-1@2x.webp': 80,
  '/images/pages/solutions_insurance-icon-2@2x.webp': 80,
  '/images/pages/solutions_insurance-icon-3@2x.webp': 80,
  '/images/pages/Group-1955@2x.webp': 80, // /pricing/ (48px desktop, 80px mobile)
  '/images/pages/Group-1956@2x.webp': 80,
  '/images/pages/Group-1957@2x.webp': 80,
  '/images/pages/Group-1958@2x.webp': 80,
  '/images/tools/logos/logo-eds.webp': 111, // /tools/* customer logo strip
  '/images/tools/logos/logo-google.webp': 111,
  '/images/tools/logos/logo-link-reit.webp': 111,
  '/images/tools/logos/logo-lks.webp': 111,
  '/images/tools/logos/logo-wp.webp': 111,
  '/images/tools/logos/logo-zapier.webp': 111,
};

function walk(dir, filter, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, filter, out);
    else if (filter(p)) out.push(p);
  }
  return out;
}

/** Map a URL found in the built site to a public/ path, or null. */
function resolveUrl(url) {
  const clean = url.replace(/^https?:\/\/(www\.)?formx\.ai/, '').split(/[?#]/)[0];
  if (!clean.startsWith('/images/')) return null;
  const candidates = [clean];
  try {
    candidates.push(decodeURIComponent(clean));
  } catch {}
  for (const c of candidates) if (existsSync(join(PUBLIC, c))) return c;
  return null;
}

// ---- 1. Collect usage from dist/ -------------------------------------------
if (!existsSync(DIST)) {
  console.error('dist/ not found; run `npm run build` first.');
  process.exit(1);
}

/** path -> { srcsetMax, displayWidths:Set, unbounded:boolean } */
const usage = new Map();
const use = (p) => {
  if (!usage.has(p)) usage.set(p, { srcsetMax: 0, displayWidths: new Set(), unbounded: false });
  return usage.get(p);
};
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[2] ?? m[3] ?? m[4]) : null;
};
const WEBP_URL = /(?:https?:\/\/(?:www\.)?formx\.ai)?\/images\/[^"'()<>\s,]*?(?:\s[^"'()<>\s,]*?)*\.webp/g;

const distFiles = walk(DIST, (p) => /\.(html|css|js|json|xml|txt)$/.test(p));
for (const file of distFiles) {
  let text = readFileSync(file, 'utf8');
  if (file.endsWith('.html')) {
    // <img> tags: record srcset descriptors and width attributes.
    text = text.replace(/<img\b[^>]*>/gi, (tag) => {
      const src = attr(tag, 'src');
      const srcset = attr(tag, 'srcset');
      if (srcset) {
        for (const part of srcset.split(/,\s+/)) {
          const m = part.trim().match(/^(.*\S)\s+(\d+)w$/);
          const p = resolveUrl(m ? m[1] : part.trim().split(/\s+/)[0]);
          if (!p) continue;
          const u = use(p);
          if (m) u.srcsetMax = Math.max(u.srcsetMax, Number(m[2]));
          else u.unbounded = true; // x-descriptors etc.
        }
      }
      const p = src && resolveUrl(src);
      if (p) {
        const u = use(p);
        if (srcset && u.srcsetMax) {
          // src is the fallback of a srcset; covered by the srcset rule if
          // listed there, otherwise keep it as is.
          if (!srcset.includes(src)) u.unbounded = true;
        } else if (DISPLAY_WIDTH[p]) u.displayWidths.add(DISPLAY_WIDTH[p]);
        else u.unbounded = true;
      }
      return ' ';
    });
  }
  // Every other reference (CSS backgrounds, meta tags, JSON-LD, JS, ...).
  for (const m of text.matchAll(WEBP_URL)) {
    const p = resolveUrl(m[0]);
    if (p) use(p).unbounded = true;
  }
}

// ---- 2. Candidates -----------------------------------------------------------
const skipSet = new Set(
  SKIP_LIST
    ? readFileSync(SKIP_LIST, 'utf8')
        .split('\n')
        .map((l) => l.trim().replace(/^public/, ''))
        .filter(Boolean)
    : [],
);
const all = walk(join(PUBLIC, 'images'), (p) => p.endsWith('.webp')).map((p) => p.slice(PUBLIC.length));

const skipped = { unreferenced: 0, skipList: 0, animated: 0, notSmaller: 0, error: 0 };
const results = [];
let before = 0;
let after = 0;

for (const p of all) {
  if (skipSet.has(p) || ALWAYS_SKIP.some((r) => r.test(p))) {
    skipped.skipList++;
    continue;
  }
  const u = usage.get(p);
  if (!u) {
    skipped.unreferenced++;
    continue;
  }
  const abs = join(PUBLIC, p);
  const input = readFileSync(abs);
  let meta;
  try {
    meta = await sharp(input).metadata();
  } catch (e) {
    skipped.error++;
    console.warn(`! ${p}: ${e.message}`);
    continue;
  }
  if ((meta.pages ?? 1) > 1) {
    skipped.animated++;
    continue;
  }

  // Target width.
  let target = Infinity;
  const isVariant = /-p-\d+\.webp$/.test(p);
  if (!isVariant && !u.unbounded) {
    const needs = [];
    if (u.srcsetMax) needs.push(u.srcsetMax);
    for (const w of u.displayWidths) needs.push(w * 2);
    if (needs.length) target = Math.max(...needs);
  }
  const resize = Number.isFinite(target) && meta.width > target ? target : null;

  const quality = QUALITY_OVERRIDES.find(([r]) => r.test(p))?.[1] ?? QUALITY;
  let pipeline = sharp(input);
  if (resize) pipeline = pipeline.resize({ width: resize, withoutEnlargement: true });
  const out = await pipeline
    .webp({ quality, effort: EFFORT, alphaQuality: 90, smartSubsample: true })
    .toBuffer();

  const row = {
    path: p,
    before: input.length,
    after: out.length,
    width: meta.width,
    newWidth: resize ?? meta.width,
    quality,
    alpha: !!meta.hasAlpha,
  };
  if (out.length > input.length * (1 - MIN_SAVING)) {
    skipped.notSmaller++;
    row.replaced = false;
    results.push(row);
    continue;
  }
  row.replaced = true;
  results.push(row);
  before += input.length;
  after += out.length;
  if (!DRY_RUN) writeFileSync(abs, out);
}

// ---- 3. Report ---------------------------------------------------------------
const mb = (n) => (n / 1024 / 1024).toFixed(2) + ' MB';
const replaced = results.filter((r) => r.replaced);
console.log(`${DRY_RUN ? '[dry run] ' : ''}replaced ${replaced.length} files: ${mb(before)} -> ${mb(after)} (saved ${mb(before - after)})`);
console.log('skipped:', skipped);
console.log('resized:', replaced.filter((r) => r.newWidth !== r.width).length);
console.log('\nTop savings:');
for (const r of [...replaced].sort((a, b) => b.before - b.after - (a.before - a.after)).slice(0, 15)) {
  console.log(
    `  ${((r.before - r.after) / 1024).toFixed(0).padStart(5)} KB  ${(r.before / 1024).toFixed(0)}->${(r.after / 1024).toFixed(0)} KB  ${r.width}${r.newWidth !== r.width ? '->' + r.newWidth : ''}px q${r.quality}  ${r.path}`,
  );
}
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ results, skipped }, null, 2));
