// Sätteri HAST plugin: lazy-load images rendered from Markdown content.
//
// Adds `loading="lazy"` and `decoding="async"` to every <img> in a Markdown
// body unless the author already set those attributes. Featured/hero images are
// rendered by the layouts (BlogPostLayout, WhatsNewLayout, CustomerStoryLayout),
// not from Markdown, so they keep their eager loading.
//
// Covers both Markdown images (`![alt](src)`, which become <img> elements) and
// raw HTML <img> tags written inline in the Markdown (kept by Sätteri as opaque
// `raw` nodes, so they are patched with a string rewrite).

const IMG_TAG = /<img\b[^>]*>/gi;

function patchRawImgTag(tag) {
  const close = tag.match(/\s*\/?\s*>$/)[0];
  let body = tag.slice(0, tag.length - close.length);
  if (!/\sloading\s*=/i.test(body)) body += ' loading="lazy"';
  if (!/\sdecoding\s*=/i.test(body)) body += ' decoding="async"';
  return body + close;
}

/** @type {import('satteri').HastPluginDefinition} */
export const lazyImagesPlugin = {
  name: 'lazy-images',
  element: {
    filter: ['img'],
    visit(node, ctx) {
      const props = node.properties ?? {};
      if (props.loading == null) ctx.setProperty(node, 'loading', 'lazy');
      if (props.decoding == null) ctx.setProperty(node, 'decoding', 'async');
    },
  },
  raw(node) {
    if (!node.value || !/<img\b/i.test(node.value)) return;
    const value = node.value.replace(IMG_TAG, patchRawImgTag);
    if (value === node.value) return;
    return { ...node, value };
  },
};
