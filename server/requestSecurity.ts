/** Same-origin guard shared by the Vercel API route and the local Vite middleware. */
export function isSameOriginRequest(
  origin: string | undefined,
  requestHost: string | undefined,
  requestProtocol?: string,
): boolean {
  if (!origin) return true;
  const trustedHost = requestHost?.split(',')[0].trim();
  const protocol = requestProtocol?.split(',')[0].trim().toLowerCase().replace(/:?$/, ':');
  if (!trustedHost || (protocol !== 'http:' && protocol !== 'https:')) return false;
  try {
    const requestOrigin = new URL(`${protocol}//${trustedHost}`).origin;
    return new URL(origin).origin === requestOrigin;
  } catch {
    return false;
  }
}
