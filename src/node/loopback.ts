// The one place plain HTTP is safe: the machine talking to itself. Node and clients both ask here.

/** `host` as in a URL or a listen address, an IPv6 one with or without brackets. */
export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}
