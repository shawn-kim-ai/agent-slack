import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChromiumLevelDB } from "../src/lib/leveldb-reader.ts";

// Log record: [crc32: 4][length: 2][type: 1][data]
function logRecord(type: number, data: Buffer): Buffer {
  const header = Buffer.alloc(7);
  header.writeUInt16LE(data.length, 4);
  header[6] = type;
  return Buffer.concat([header, data]);
}

const sized = (text: string) => {
  const bytes: number[] = [];
  let length = text.length;
  for (; length > 0x7f; length >>>= 7) {
    bytes.push((length & 0x7f) | 0x80);
  }
  return Buffer.concat([Buffer.from([...bytes, length]), Buffer.from(text)]);
};

// Write batch with one put; key and value lengths must stay below 2^21.
function put(key: string, value: string): Buffer {
  return Buffer.concat([Buffer.alloc(12), Buffer.from([1]), sized(key), sized(value)]);
}

test("keeps a log record that starts with an empty FIRST fragment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "leveldb-log-"));
  try {
    // The filler leaves exactly 7 bytes in the 32KB block: room for a header and no data.
    const filler = put("pad", "x".repeat(32_768 - 7 - 7 - put("pad", "").length - 2));
    expect(7 + filler.length).toBe(32_768 - 7);
    await writeFile(
      join(dir, "000001.log"),
      Buffer.concat([
        logRecord(1, filler),
        logRecord(2, Buffer.alloc(0)),
        logRecord(4, put("split", "value")),
      ]),
    );

    const keys = (await readChromiumLevelDB(dir)).map((e) => e.key.toString());
    expect(keys).toEqual(["pad", "split"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
