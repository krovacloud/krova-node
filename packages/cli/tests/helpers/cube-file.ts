import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BLOCK = 512;

/** What `manifest.json` holds in a real `.cube` (see krova-cloud lib/storage/cube-archive/manifest.ts). */
export function manifestFor(overrides: Record<string, unknown> = {}) {
  return {
    format: "krova-cube-v1",
    exportedAt: "2026-12-01T00:00:00.000Z",
    source: { platform: "krova-cloud", platformVersion: null, cubeId: "cube_src", cubeName: "web-backup", spaceId: "space_src" },
    config: { vcpus: 2, ramMb: 2048, diskLimitGb: 20, imageId: "ubuntu-24.04", userData: null, kernelArgs: null },
    rootfs: {
      filename: "rootfs.ext4.zst",
      compressedSizeBytes: 1000,
      uncompressedSizeBytes: 20 * 1024 * 1024 * 1024,
      compression: "zstd",
      sha256: "a".repeat(64),
    },
    ...overrides,
  };
}

/** One USTAR header block for a regular file called `name` of `size` bytes. */
export function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  const sum = [...header].reduce((a, b) => a + b, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

/** The first tar entry of a `.cube`: manifest.json, padded to a block boundary. */
export function manifestEntry(manifest: unknown, name = "manifest.json"): Buffer {
  const body = Buffer.from(typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2), "utf8");
  const padded = Buffer.alloc(Math.ceil(body.length / BLOCK) * BLOCK);
  body.copy(padded);
  return Buffer.concat([tarHeader(name, body.length), padded]);
}

/**
 * A file shaped like a `.cube`: the manifest entry, then filler bytes (a
 * repeating pattern, so a part cut at the wrong offset is noticed) up to
 * `totalBytes`. Returns the path.
 */
export function writeCubeFile(totalBytes: number, manifest: unknown = manifestFor()): string {
  const head = manifestEntry(manifest);
  const rest = Buffer.alloc(Math.max(0, totalBytes - head.length));
  for (let i = 0; i < rest.length; i++) rest[i] = (i * 31 + 7) & 0xff;
  const dir = mkdtempSync(join(tmpdir(), "krova-cube-"));
  const path = join(dir, "backup.cube");
  writeFileSync(path, Buffer.concat([head, rest]));
  return path;
}
