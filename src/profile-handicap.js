// A new profile's numeric zero is a storage default, not a confirmed scratch index.
export function onFileHandicap(profile) {
  const stored = profile?.handicap_index;
  if (profile?.handicap_needs_entry === true || !(typeof stored === 'number' || typeof stored === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(stored.trim()))) return null;
  const index = Number(stored);
  return index >= -10 && index <= 54 && Number.isInteger(index * 10) ? index : null;
}
