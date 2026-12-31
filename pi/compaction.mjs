const COMPACT_PREFIX = '[compacted old tool output:';
const MIN_MASK_BYTES = 320;
const MAX_FIRST_LINE_CHARS = 140;

export function estimateWireBytes(input) {
  return Buffer.byteLength(JSON.stringify(input), 'utf8');
}

export function maybeCompact({ input, thresholdBytes = 240_000, keepRecentOutputs = 6 }) {
  const beforeBytes = estimateWireBytes(input);
  if (beforeBytes < thresholdBytes) {
    return { compacted: false, input, savedBytes: 0, maskedCount: 0 };
  }

  const outputIndices = [];
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (item?.type === 'function_call_output' && typeof item.output === 'string') {
      outputIndices.push(i);
    }
  }

  const keep = Math.max(0, keepRecentOutputs);
  const eligibleCount = Math.max(0, outputIndices.length - keep);
  const eligibleIndices = outputIndices.slice(0, eligibleCount);

  let maskedCount = 0;
  let nextInput = null;

  for (const idx of eligibleIndices) {
    const item = input[idx];
    if (item.output.startsWith(COMPACT_PREFIX)) continue;
    const origBytes = Buffer.byteLength(item.output, 'utf8');
    if (origBytes <= MIN_MASK_BYTES) continue;

    const rawFirst = item.output.split(/\r?\n/, 1)[0].trim();
    const firstLine = rawFirst.length > MAX_FIRST_LINE_CHARS
      ? rawFirst.slice(0, MAX_FIRST_LINE_CHARS)
      : rawFirst;
    const marker = `${COMPACT_PREFIX} ${firstLine}; ${origBytes} bytes omitted — re-read exact range if needed]`;

    if (!nextInput) nextInput = input.slice();
    nextInput[idx] = { ...item, output: marker };
    maskedCount++;
  }

  if (maskedCount === 0) {
    return { compacted: false, input, savedBytes: 0, maskedCount: 0 };
  }

  const afterBytes = estimateWireBytes(nextInput);
  return {
    compacted: true,
    input: nextInput,
    savedBytes: beforeBytes - afterBytes,
    maskedCount,
  };
}
