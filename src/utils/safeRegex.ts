const MAX_PATTERN_LENGTH = 256;
const MAX_QUANTIFIERS = 6;

interface GroupState {
  hasQuantifier: boolean;
  hasAlternation: boolean;
}

export function createSafeRegex(pattern: string, flags = 'i'): RegExp | null {
  if (typeof pattern !== 'string' ||
      pattern.length > MAX_PATTERN_LENGTH ||
      /\\[1-9]|\(\?/.test(pattern)) {
    return null;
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
        return null;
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
      if (quantifierCount > MAX_QUANTIFIERS) return null;
      for (const group of groups) group.hasQuantifier = true;
    }
  }

  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}
