/** Ignore in-page anchors while keeping query changes and hash-router destinations. */
export function routeKey(url: string): string {
  const hash = url.indexOf('#');
  if (hash < 0) return url;
  if (url[hash + 1] !== '/' && url[hash + 1] !== '!') return url.slice(0, hash);
  const anchor = url.indexOf('#', hash + 1);
  return anchor < 0 ? url : url.slice(0, anchor);
}
