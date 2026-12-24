const MAX_PATTERN_LENGTH = 256;
const MAX_QUANTIFIERS = 6;
const MAX_SAFE_REGEX_CACHE = 512;

interface GroupState {
  hasQuantifier: boolean;
  hasAlternation: boolean;
}

const validatedPatternCache = new Map<string, boolean>();
const statelessRegexCache = new Map<string, RegExp>();

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

function isPatternSafe(pattern: string): boolean {
  const cached = validatedPatternCache.get(pattern);
  if (cached !== undefined) return cached;

  if (typeof pattern !== 'string' ||
      pattern.length > MAX_PATTERN_LENGTH ||
      /\\[1-9]|\(\?/.test(pattern)) {
    setBoundedCache(validatedPatternCache, pattern, false, MAX_SAFE_REGEX_CACHE);
    return false;
  }

  const groups: GroupState[] = [];
  let inCharacterClass = false;
  let isEscaped = false;
  let quantifierCount = 0;

  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];

    if (isEscaped) {
      isEscaped = false;
      continue;
    }
    if (character === '\\') {
      isEscaped = true;
      continue;
    }
    if (inCharacterClass) {
      if (character === ']') inCharacterClass = false;
      continue;
    }
    if (character === '[') {
      inCharacterClass = true;
      continue;
    }
    if (character === '(') {
      groups.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (character === '|') {
      const currentGroup = groups[groups.length - 1];
      if (currentGroup) currentGroup.hasAlternation = true;
      continue;
    }
    if (character === ')') {
      const closedGroup = groups.pop();
      const nextCharacter = pattern[index + 1];
      const isQuantified = nextCharacter === '*' ||
        nextCharacter === '+' ||
        nextCharacter === '?' ||
        (nextCharacter === '{' && /^\{\d/.test(pattern.slice(index + 1)));
      if (isQuantified && closedGroup && (closedGroup.hasQuantifier || closedGroup.hasAlternation)) {
        setBoundedCache(validatedPatternCache, pattern, false, MAX_SAFE_REGEX_CACHE);
        return false;
      }
      if (isQuantified && groups.length > 0) {
        groups[groups.length - 1].hasQuantifier = true;
      }
      continue;
    }

    const isQuantifier = character === '*' ||
      character === '+' ||
      character === '?' ||
      (character === '{' && /^\{\d/.test(pattern.slice(index)));
    if (isQuantifier) {
      quantifierCount += 1;
      if (quantifierCount > MAX_QUANTIFIERS) {
        setBoundedCache(validatedPatternCache, pattern, false, MAX_SAFE_REGEX_CACHE);
        return false;
      }
      for (const group of groups) group.hasQuantifier = true;
    }
  }

  setBoundedCache(validatedPatternCache, pattern, true, MAX_SAFE_REGEX_CACHE);
  return true;
}

export function createSafeRegex(pattern: string, flags = 'i'): RegExp | null {
  if (typeof pattern !== 'string' || !isPatternSafe(pattern)) {
    return null;
  }

  const isStateful = flags.includes('g') || flags.includes('y');
  const cacheKey = `${flags}\0${pattern}`;
  if (!isStateful) {
    const cachedRegex = statelessRegexCache.get(cacheKey);
    if (cachedRegex) return cachedRegex;
  }

  try {
    const compiled = new RegExp(pattern, flags);
    if (!isStateful) {
      setBoundedCache(statelessRegexCache, cacheKey, compiled, MAX_SAFE_REGEX_CACHE);
    }
    return compiled;
  } catch {
    return null;
  }
}
