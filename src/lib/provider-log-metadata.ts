/** Accept only a UUID-shaped inbound trace ID; otherwise use server correlation. */
export function safeProviderRequestId(value: string | null, fallback: string): string {
  if (!value || value.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return fallback;
  }
  return value.toLowerCase();
}
