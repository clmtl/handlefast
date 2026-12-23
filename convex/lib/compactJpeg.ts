"use node";
import { decode, encode } from "jpeg-js";
// Only transport copies of already cleared evidence. Keep the original in storage.
export function compactJpeg(bytes: ArrayBuffer) {
  const src = decode(new Uint8Array(bytes), {
    useTArray: true,
    maxMemoryUsageInMB: 260,
    maxResolutionInMP: 24,
    tolerantDecoding: false,
  });
  const scale = Math.min(1, 1440 / Math.max(src.width, src.height));
  const width = Math.max(1, Math.round(src.width * scale)),
    height = Math.max(1, Math.round(src.height * scale));
  const data = new Uint8Array(4 * width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i =
        4 *
        (Math.floor(((y + 0.5) * src.height) / height) * src.width +
          Math.floor(((x + 0.5) * src.width) / width));
      data.set(src.data.subarray(i, i + 4), 4 * (y * width + x));
    }
  const result = encode({ width, height, data }, 78).data;
  if (result.byteLength > 1500000 || result.byteLength >= bytes.byteLength)
    throw Error("No suitable transport copy");
  return result;
}
