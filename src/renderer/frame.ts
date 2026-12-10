/** True in the root window. Cluster views render in an iframe inside it; a cross-origin access error also means framed. */
export function isRootFrame(): boolean {
  try {
    return globalThis.top === globalThis.self;
  } catch {
    return false;
  }
}
