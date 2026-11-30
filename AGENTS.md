# Agent notes for formx.ai

Astro 7 static site, deployed on Netlify. Build with `npm run build`, check with `npm run preview`.

## Images

Images live in `public/images/` and are served exactly as committed: there is no `astro:assets` pipeline, so nothing compresses or resizes them for you. Every byte you commit is a byte a visitor downloads.

### Which format

| What it is | Format | Size and quality |
|---|---|---|
| Blog/What's New/customer-story hero (`featured_image`) | WebP | max 1600px wide, q80 |
| Photo, illustration or diagram in a page or post body | WebP | max 1600px wide (smaller if it's never shown that wide), q80 |
| Screenshot or UI image with small text | WebP | q80, then look at it; use q85–90 if text is soft. Never resize so text gets blurry |
| Share image (`og_image`, `ogImage`, `SITE_DEFAULT_OG_IMAGE`) | **JPEG** q85 for photos/screenshots, **PNG** for logos and flat art | 1200px wide (1200×630 is ideal). **Never WebP**: LinkedIn and other scrapers handle it poorly |
| Logo or icon that exists as real vector art | SVG (run it through `npx svgo`) | — |
| Logo or icon that only exists as raster | WebP with alpha | 2–3× the width it's displayed at, not the 2000px+ export |
| Header mega-menu icons (they change colour on hover via `currentColor`) | `<symbol>` in `public/images/ui/nav-sprite.svg`, used with `<svg><use href="/images/ui/nav-sprite.svg#id"/></svg>` | — |
| Favicons | PNG | leave as is |
| Animation | Leave existing GIFs alone. For anything new or large, use a muted looping MP4/WebM `<video>` instead of a GIF | — |
| Downloadable PDF | Compress before committing (aim for under ~2 MB) | — |

Never commit an SVG that only wraps an embedded PNG/JPEG (`<image href="data:image/...">`). It is a raster image with extra overhead; export a WebP instead. (One such file was 1.6 MB; its WebP is 14 KB.)

Typical results to sanity-check against: a 1600px blog hero is 30–90 KB as WebP. If a new image is over ~200 KB, it's probably too big or the wrong format.

### Tools

- **New PNG/JPEG images:** `node scripts/convert-images-to-webp.mjs` (or `--dry-run` first). It finds every PNG/JPEG referenced by the site, writes a WebP beside each, and rewrites the references. It also keeps share images on the original: it adds `og_image:` frontmatter when it changes a `featured_image`, and never rewrites share-image lines. Run it after adding images, then commit the WebP files and the rewritten sources.
- **Existing WebP files that look too big:** `npm run build && node scripts/recompress-webp.mjs --dry-run`. It recompresses in place under the same name, and it never resizes Webflow srcset variants (`-p-500`, `-p-800`, …), because the `w` in `srcset` must stay true.
- Both use `sharp`, which is already a devDependency. For one-off conversions write a tiny Node script with `sharp` rather than adding tools.

### File names

- Use lowercase-hyphenated names, unique across the folder: `pdf-to-json-hero.webp`, not `proxyimage.png` or `Screenshot 2026-04-13 at 10.16.40 PM.png`.
- Don't put spaces, `%`, `&`, `'`, `,` or `#` in names. Names with a literal `%26`/`%27`/`%25` 404 under `astro preview` and are easy to break.
- **Never give a different picture an existing name.** If `foo.png` and `foo.jpg` both exist, or `foo.webp` already exists and shows something else, the WebP must get a distinct name (the conversion script uses `foo-png.webp`). Reusing a name once made seven blog images show the wrong picture.
- When converting, keep the original PNG/JPEG on disk: other sites, search engines and old shares may link to it. Only the site's own references change.

### Loading and markup

- **Always** set `width` and `height` to the image's real proportions, so the browser reserves space before it loads.
- **Hero / first image on screen** (the LCP image): `loading="eager"` plus `fetchpriority="high"`. Only one per page. `HeroSection.astro` already does this.
- **Everything below the first screen:** `loading="lazy" decoding="async"`. Images inside Markdown bodies get this automatically from `src/lib/lazy-images-plugin.mjs`; card components (`BlogCard`, `GridCard`) take an `eager` prop for the first row only.
- **Images in hidden Webflow tab panes:** lazy only if the pane keeps its size while the image loads. If the pane is sized by its content, a lazy image makes it collapse and then jump when the tab is clicked. On `/products/id-card/`, `/products/ocr/`, `/products/document-workspace/` (workflows tabs), `/products/document-extractor/` (features tabs) and `/why-formx/`, the tab images are deliberately `eager` for this reason; check on a throttled connection before changing them.
- `srcset`/`sizes`: keep the ones Webflow generated. A new large image shown at different widths on desktop and mobile should get a `srcset` with 2–3 widths (for example 800w and 1600w).

### Before you commit images

1. `npm run build`.
2. Check every `/images/...` path in `dist/**/*.html` exists in `dist/` (a missing image is easy to miss on a 197-page site).
3. Look at the converted image (an agent can open it with an image viewer or its Read tool) — especially screenshots with text.
4. Check `og:image` in the built HTML of any page you touched still points to a JPEG/PNG.
