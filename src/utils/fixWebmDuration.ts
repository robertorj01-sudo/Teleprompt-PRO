/**
 * Safely injects or updates the EBML Duration element in a WebM Blob produced by MediaRecorder
 * (which normally leaves duration as N/A / Infinity), preventing players from truncating or failing to seek.
 * Falls back cleanly to the original Blob if the container is not WebM or has unexpected structure.
 */

function readVintLength(firstByte: number): number {
  if (firstByte === 0) return 0;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (firstByte & mask) === 0) {
    mask >>= 1;
    length++;
  }
  return length <= 8 ? length : 0;
}

function readElementId(bytes: Uint8Array, offset: number): { id: number; length: number } | null {
  if (offset >= bytes.length) return null;
  const length = readVintLength(bytes[offset]);
  if (length === 0 || length > 4 || offset + length > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < length; i++) {
    id = id * 256 + bytes[offset + i];
  }
  return { id, length };
}

function readDataSize(
  bytes: Uint8Array,
  offset: number
): { size: number; length: number; isUnknown: boolean } | null {
  if (offset >= bytes.length) return null;
  const length = readVintLength(bytes[offset]);
  if (length === 0 || offset + length > bytes.length) return null;

  const firstMask = (1 << (8 - length)) - 1;
  let size = bytes[offset] & firstMask;
  let allOnes = (bytes[offset] & firstMask) === firstMask;

  for (let i = 1; i < length; i++) {
    size = size * 256 + bytes[offset + i];
    if (bytes[offset + i] !== 0xff) {
      allOnes = false;
    }
  }

  return { size, length, isUnknown: allOnes };
}

function encodeDataSize(value: number, minWidth: number): Uint8Array | null {
  let width = Math.max(1, minWidth);
  while (width <= 8) {
    const maxVal = Math.pow(2, 7 * width) - 2;
    if (value <= maxVal) {
      const out = new Uint8Array(width);
      let remaining = value;
      for (let i = width - 1; i >= 0; i--) {
        out[i] = remaining & 0xff;
        remaining = Math.floor(remaining / 256);
      }
      out[0] |= 1 << (8 - width);
      return out;
    }
    width++;
  }
  return null;
}

export async function fixWebmDuration(blob: Blob, durationSeconds: number): Promise<Blob> {
  if (!blob.type.includes('webm') || durationSeconds <= 0) {
    return blob;
  }

  try {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let offset = 0;

    // Locate Segment (0x18538067) after EBML header
    let segmentHeaderEnd = -1;
    let segmentSizeInfo: { offset: number; size: number; length: number; isUnknown: boolean } | null = null;

    while (offset < Math.min(bytes.length, 4096)) {
      const el = readElementId(bytes, offset);
      if (!el) return blob;
      const sz = readDataSize(bytes, offset + el.length);
      if (!sz) return blob;

      if (el.id === 0x18538067) {
        segmentSizeInfo = {
          offset: offset + el.length,
          size: sz.size,
          length: sz.length,
          isUnknown: sz.isUnknown,
        };
        segmentHeaderEnd = offset + el.length + sz.length;
        break;
      }

      if (sz.isUnknown) return blob;
      offset += el.length + sz.length + sz.size;
    }

    if (segmentHeaderEnd < 0 || !segmentSizeInfo) return blob;

    // Walk top-level children of Segment up to Info (0x1549A966)
    let cursor = segmentHeaderEnd;
    let infoStart = -1;
    let infoSizeOffset = -1;
    let infoSizeLength = 0;
    let infoPayloadStart = -1;
    let infoPayloadSize = 0;

    while (cursor < Math.min(bytes.length, segmentHeaderEnd + 8192)) {
      const el = readElementId(bytes, cursor);
      if (!el) break;
      const sz = readDataSize(bytes, cursor + el.length);
      if (!sz || sz.isUnknown) break;

      // Abort if SeekHead exists before Info so byte offsets aren't invalidated
      if (el.id === 0x114d9b74) {
        return blob;
      }

      if (el.id === 0x1549a966) {
        infoStart = cursor;
        infoSizeOffset = cursor + el.length;
        infoSizeLength = sz.length;
        infoPayloadStart = cursor + el.length + sz.length;
        infoPayloadSize = sz.size;
        break;
      }

      cursor += el.length + sz.length + sz.size;
    }

    if (infoStart < 0 || infoPayloadStart + infoPayloadSize > bytes.length) {
      return blob;
    }

    // Inspect children of Info for TimestampScale (0x2AD7B1) and existing Duration (0x4489)
    let timestampScaleNs = 1_000_000;
    let durationOffset = -1;
    let durationSize = 0;

    let infoCursor = infoPayloadStart;
    const infoEnd = infoPayloadStart + infoPayloadSize;
    while (infoCursor < infoEnd) {
      const el = readElementId(bytes, infoCursor);
      if (!el) break;
      const sz = readDataSize(bytes, infoCursor + el.length);
      if (!sz || sz.isUnknown) break;

      const valueStart = infoCursor + el.length + sz.length;
      if (valueStart + sz.size > infoEnd) break;

      if (el.id === 0x2ad7b1 && sz.size >= 1 && sz.size <= 8) {
        let scale = 0;
        for (let i = 0; i < sz.size; i++) {
          scale = scale * 256 + bytes[valueStart + i];
        }
        if (scale > 0) timestampScaleNs = scale;
      } else if (el.id === 0x4489) {
        durationOffset = valueStart;
        durationSize = sz.size;
      }

      infoCursor = valueStart + sz.size;
    }

    const ebmlDurationValue = (durationSeconds * 1_000_000_000) / timestampScaleNs;

    // Case 1: Duration element already exists — overwrite in place
    if (durationOffset >= 0 && (durationSize === 4 || durationSize === 8)) {
      const out = new Uint8Array(bytes);
      const view = new DataView(out.buffer, durationOffset, durationSize);
      if (durationSize === 8) {
        view.setFloat64(0, ebmlDurationValue, false);
      } else {
        view.setFloat32(0, ebmlDurationValue, false);
      }
      return new Blob([out], { type: blob.type });
    }

    // Case 2: Insert Duration element (0x44 0x89 0x88 + 8-byte float64 = 11 bytes) at end of Info
    const durationElement = new Uint8Array(11);
    durationElement[0] = 0x44;
    durationElement[1] = 0x89;
    durationElement[2] = 0x88; // size 8
    new DataView(durationElement.buffer).setFloat64(3, ebmlDurationValue, false);

    const newInfoPayloadSize = infoPayloadSize + durationElement.length;
    const newInfoSizeBytes = encodeDataSize(newInfoPayloadSize, infoSizeLength);
    if (!newInfoSizeBytes) return blob;

    const infoSizeDelta = newInfoSizeBytes.length - infoSizeLength;
    const totalDelta = durationElement.length + infoSizeDelta;

    let newSegmentSizeBytes: Uint8Array | null = null;
    if (!segmentSizeInfo.isUnknown) {
      newSegmentSizeBytes = encodeDataSize(
        segmentSizeInfo.size + totalDelta,
        segmentSizeInfo.length
      );
      // Skip insertion if Segment size VINT width would need to grow
      if (!newSegmentSizeBytes || newSegmentSizeBytes.length !== segmentSizeInfo.length) {
        return blob;
      }
    }

    const out = new Uint8Array(bytes.length + totalDelta);
    // Copy up to Info size field
    out.set(bytes.subarray(0, infoSizeOffset), 0);
    // Patch Segment size if finite
    if (newSegmentSizeBytes) {
      out.set(newSegmentSizeBytes, segmentSizeInfo.offset);
    }
    // Write updated Info size
    out.set(newInfoSizeBytes, infoSizeOffset);
    // Copy existing Info payload
    const outPayloadStart = infoSizeOffset + newInfoSizeBytes.length;
    out.set(bytes.subarray(infoPayloadStart, infoEnd), outPayloadStart);
    // Append Duration element
    out.set(durationElement, outPayloadStart + infoPayloadSize);
    // Copy rest of WebM file
    out.set(bytes.subarray(infoEnd), outPayloadStart + infoPayloadSize + durationElement.length);

    return new Blob([out], { type: blob.type });
  } catch {
    return blob;
  }
}
