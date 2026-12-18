/** Characters outside RFC 5987 `attr-char` that `encodeURIComponent` keeps. */
const NON_ATTR_CHARS = /['()*]/g;

/**
 * `attachment` disposition for a stored original (RFC 6266): an ASCII
 * `filename` fallback plus `filename*=UTF-8''…` for the exact name. The
 * fallback drops accents, replaces anything outside printable ASCII
 * (including CR/LF, so the header cannot be split) and escapes `"` and `\`.
 */
export function buildContentDisposition(filename: string): string {
  const fallback = filename
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/[\\"]/g, '\\$&');
  const encoded = encodeURIComponent(filename).replace(
    NON_ATTR_CHARS,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
