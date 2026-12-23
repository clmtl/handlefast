import { it, expect } from "vitest";
import { decode, encode } from "jpeg-js";
import { compactJpeg } from "./compactJpeg";
it("preserves proportion and removes comments", () => {
  const img = encode(
    { width: 1600, height: 800, data: Buffer.alloc(1600 * 800 * 4, 170), comments: ["private"] },
    95,
  );
  const out = compactJpeg(new Uint8Array(img.data).buffer);
  expect(out.length).toBeLessThan(img.data.length);
  expect(out.includes("private")).toBe(false);
  expect(decode(out)).toMatchObject({ width: 1440, height: 720 });
});
it("fails closed on invalid data", () => expect(() => compactJpeg(new ArrayBuffer(15))).toThrow());
