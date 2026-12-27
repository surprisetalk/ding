import sharp from "sharp";

// Shared prelude for the sharp-backed image bots: decode, turn a photo upright, then scale the long edge to maxDim.
// Lives here, not in bots.ts, so the shared module never pulls in sharp.
export const fitSharp = async (bytes: Uint8Array, maxDim: number) => {
  const img = sharp(bytes).autoOrient();
  const { autoOrient: { width, height } } = await img.metadata();
  const scale = Math.min(1, maxDim / Math.max(width, height));
  return { img, w: Math.round(width * scale), h: Math.round(height * scale) };
};
