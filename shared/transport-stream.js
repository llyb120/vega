// TypeScript and MPEG transport streams share .ts, including the OS-provided MIME.
// Look for three packet sync bytes plus binary data, never just a leading "G".
export const VIDEO_PREFIX_BYTES = 512;

export function isTransportStream(bytes) {
  const sync = (offset, stride) =>
    bytes[offset] === 0x47 && bytes[offset + stride] === 0x47 && bytes[offset + stride * 2] === 0x47;
  if (!sync(0, 188) && !sync(4, 192) && !sync(0, 204)) return false;
  return bytes.subarray(0, VIDEO_PREFIX_BYTES).some(b => b < 9 || (b > 13 && b < 32) || b === 0xff);
}
