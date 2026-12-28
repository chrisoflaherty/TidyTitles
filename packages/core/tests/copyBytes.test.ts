import { describe, expect, it, vi } from "vitest";
import { copyBytes, SourceChangedError } from "../src/copyBytes";

/** Simulate short reads and writes, failing quickly if an offset stalls. */
function handles(data: string, writeLimit = 2) {
  const source = Buffer.from(data);
  const destination = Buffer.alloc(source.length);
  const read = vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
    if (read.mock.calls.length > data.length + 1) throw new Error("read loop stalled");
    const bytesRead = source.copy(buffer, offset, position, position + Math.min(length, 3));
    return { bytesRead, buffer };
  });
  const write = vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
    if (write.mock.calls.length > data.length + 1) throw new Error("write loop stalled");
    const bytesWritten = buffer.copy(destination, position, offset, offset + Math.min(length, writeLimit));
    return { bytesWritten, buffer };
  });
  const copy = (size: number) => copyBytes({ read }, { write }, size);
  return { read, write, copy, destination };
}

describe("bounded file copies", () => {
  it("retries short reads and writes at the next byte and stops at the requested size", async () => {
    const { copy, destination } = handles("abcdefghij");
    await copy(8);
    expect(destination.toString()).toBe("abcdefgh\0\0");
  });

  it("finishes empty files without issuing a zero-byte read", async () => {
    const { copy, read, write } = handles("");
    await copy(0);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("stops at the first early EOF", async () => {
    const { copy, read } = handles("abc");
    await expect(copy(10)).rejects.toBeInstanceOf(SourceChangedError);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("stops at the first write that makes no progress", async () => {
    const { copy, write } = handles("abc", 0);
    await expect(copy(3)).rejects.toThrow("No bytes were written");
    expect(write).toHaveBeenCalledTimes(1);
  });
});
