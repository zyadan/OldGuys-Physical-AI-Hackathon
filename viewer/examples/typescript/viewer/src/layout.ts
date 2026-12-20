let revision: number | undefined;
export function observeLayout(next: number) {
  if (revision !== undefined && revision !== next) location.reload();
  revision = next;
}
export function layoutHeaders(): Record<string, string> {
  return revision === undefined ? {} : { "X-Station-Layout": String(revision) };
}
