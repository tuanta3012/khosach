export const METADATA_NOT_FOUND = 'NONE';

export function isMetadataNotFound(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toUpperCase() === METADATA_NOT_FOUND;
}

export function getMetadataDisplayValue(value: unknown): string {
  if (typeof value !== 'string' || isMetadataNotFound(value)) return '';
  return value.trim();
}

export function getCategoryDisplayValue(value: unknown): string {
  return getMetadataDisplayValue(value) || 'Chung';
}

export function resolveMetadataText(value: unknown, fallback?: unknown): string {
  return mergeMetadataText(value, fallback) || METADATA_NOT_FOUND;
}

export function mergeMetadataText(...values: unknown[]): string {
  let hasUnavailableValue = false;
  for (const candidate of values) {
    if (isMetadataNotFound(candidate)) {
      hasUnavailableValue = true;
      continue;
    }
    const resolved = getMetadataDisplayValue(candidate);
    if (resolved) return resolved;
  }
  return hasUnavailableValue ? METADATA_NOT_FOUND : '';
}

export function mergeMetadataCategory(...values: unknown[]): string {
  let hasUnavailableValue = false;
  for (const candidate of values) {
    if (isMetadataNotFound(candidate)) {
      hasUnavailableValue = true;
      continue;
    }
    const resolved = getMetadataDisplayValue(candidate);
    if (resolved && resolved.toLocaleLowerCase() !== 'chung') return resolved;
  }
  return hasUnavailableValue ? METADATA_NOT_FOUND : 'Chung';
}

export function resolveMetadataCategory(...values: unknown[]): string {
  const resolved = mergeMetadataCategory(...values);
  return resolved === 'Chung' ? METADATA_NOT_FOUND : resolved;
}
