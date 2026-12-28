interface Reader {
  read(data: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
}

interface Writer {
  write(data: Buffer, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>;
}

const CHUNK = 1024 * 1024;

export class SourceChangedError extends Error {
  constructor() {
    super("The source file changed while it was being copied");
  }
}

/** A short write is legal. A zero-length write cannot advance the loop. */
export async function writeAll(out: Writer, data: Buffer, position: number): Promise<void> {
  let done = 0;
  while (done < data.length) {
    const { bytesWritten } = await out.write(data, done, data.length - done, position + done);
    if (!bytesWritten) throw new Error("No bytes were written");
    done += bytesWritten;
  }
}

/** Copy exactly the initial length. A growing file cannot extend the loop,
 * and an early EOF must fail instead of repeatedly reading the same offset. */
export async function copyBytes(input: Reader, out: Writer, size: number): Promise<void> {
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("Invalid file size");
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK, size));
  let position = 0;
  while (position < size) {
    const length = Math.min(buffer.length, size - position);
    const { bytesRead } = await input.read(buffer, 0, length, position);
    if (!bytesRead) throw new SourceChangedError();
    await writeAll(out, buffer.subarray(0, bytesRead), position);
    position += bytesRead;
  }
}
