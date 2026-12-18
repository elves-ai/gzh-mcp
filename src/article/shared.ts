import { readFileSync } from 'node:fs';
import type { CheerioAPI } from 'cheerio';

export const unsafeElements =
  'script, style, iframe, object, embed, form, input, button, link, meta, base, template, noscript, svg, math';
export const dangerousCSS = /url\s*\(|expression\s*\(|@import|\\/i;
export const httpURL = /^https?:\/\//i;
export const rasterURL = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i;

export function first(...values: (string | undefined)[]): string {
  return values.find((value) => value?.trim()) ?? '';
}

export function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function escapeHTML(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function readText(path: string, label: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`读取${label}失败：${error}`, { cause: error });
  }
}

const removedAttributes = new Set(['srcdoc', 'srcset', 'contenteditable', 'autofocus', 'ping']);
const urlAttributes = new Set(['href', 'xlink:href', 'src', 'data-src']);

// Template imports and pulled drafts are cleaned. A manifest additionally fails
// closed on unsafe markup before sanitization instead of silently changing it.
export function sanitize($: CheerioAPI, root: ReturnType<CheerioAPI>): void {
  if (root.is(unsafeElements)) throw new Error('不支持的正文容器');
  root.find(unsafeElements).remove();
  root.add(root.find('*')).each((_, node) => {
    const el = $(node);
    for (const [name, value] of Object.entries(el.attr() ?? {})) {
      const normalized = value.trim().replace(/[\x00-\x20]/g, '');
      if (
        name.startsWith('on') ||
        removedAttributes.has(name) ||
        (urlAttributes.has(name) && /^(?:(?:javascript|vbscript):|data:text\/html)/i.test(normalized)) ||
        (name === 'style' && dangerousCSS.test(value))
      ) {
        el.removeAttr(name);
      }
    }
  });
}
