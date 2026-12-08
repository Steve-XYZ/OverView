import { createReadStream } from "node:fs";

/** Read bounded UTF-8 lines with byte offsets, preserving incomplete append tails. */
export async function* boundedLines(path: string, max: number,
  options: { start?: number; end?: number; keepFinal?: boolean } = {}): AsyncGenerator<{ text: string | null; offset: number }> {
  const stream = createReadStream(path, {
    ...(options.start === undefined ? {} : { start: options.start }),
    ...(options.end === undefined ? {} : { end: options.end }),
  });
  let offset = options.start ?? 0;
  let length = 0;
  let pieces: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let cursor = 0;
    while (cursor < chunk.length) {
      const lineEnd = chunk.indexOf(10, cursor);
      const end = lineEnd === -1 ? chunk.length : lineEnd;
      const piece = chunk.subarray(cursor, end);
      length += piece.length;
      if (length <= max) pieces.push(piece);
      else pieces = [];
      if (lineEnd === -1) break;
      yield { text: length <= max ? Buffer.concat(pieces, length).toString("utf8").replace(/\r$/, "") : null,
        offset: offset + lineEnd + 1 };
      length = 0;
      pieces = [];
      cursor = lineEnd + 1;
    }
    offset += chunk.length;
  }
  if (options.keepFinal && length > 0) {
    yield { text: length <= max ? Buffer.concat(pieces, length).toString("utf8").replace(/\r$/, "") : null, offset };
  }
}
