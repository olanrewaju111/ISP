/**
 * Read an incoming request body with a hard byte ceiling.
 *
 * Content-Length is an early rejection hint only: the stream is counted as
 * well, so chunked requests cannot bypass the limit. The caller may then
 * construct a bounded Request for multipart parsing without handing an
 * unbounded stream to Request.formData().
 */
export async function readRequestBodyBounded(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("Maximum request body size must be a non-negative safe integer");
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^\\d+$/.test(contentLength)) {
      throw new RangeError("Invalid Content-Length");
    }
    if (Number(contentLength) > maxBytes) {
      throw new RangeError("Request body exceeds the permitted size");
    }
  }

  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Request body exceeds the permitted size").catch(() => undefined);
        throw new RangeError("Request body exceeds the permitted size");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
