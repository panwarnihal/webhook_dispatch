export function normalizeHostname(raw: string): string {
  let host = raw.trim().toLowerCase();

  if (host.startsWith('[')) {
    const endBracket = host.indexOf(']');
    if (endBracket !== -1) {
      host = host.slice(1, endBracket);
    }
  } else {
    const firstColon = host.indexOf(':');
    const lastColon = host.lastIndexOf(':');
    if (firstColon !== -1 && firstColon === lastColon) {
      host = host.slice(0, firstColon);
    }
  }

  return host.replace(/\.+$/, '');
}

export function extractHostname(url: URL): string {
  return normalizeHostname(url.hostname);
}
