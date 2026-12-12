function normalizeForIdentity(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function hasVietnameseTitleSignals(title: string): boolean {
  const lower = title.toLowerCase();
  if (/[ăằắẳẵặđơờớởỡợưừứửữự]/u.test(lower)) return true;
  if ((lower.match(/[áàảãạâầấẩẫậăằắẳẵặéèẻẽẹêềếểễệíìỉĩịóòỏõọôồốổỗộơờớởỡợúùủũụưừứửữựýỳỷỹỵ]/gu) || []).length >= 2) {
    return true;
  }

  const vietnameseWords = new Set([
    'ao', 'binh', 'choang', 'chien', 'cua', 'dac', 'duc', 'doi', 'gia', 'gioi',
    'hanh', 'hao', 'hoach', 'hoa', 'ke', 'ky', 'long', 'luu', 'mac', 'mat',
    'me', 'mot', 'nha', 'nhan', 'nhung', 'phieu', 'phat', 'rung', 'sach',
    'song', 'tam', 'than', 'thien', 'thoi', 'tinh', 'tranh', 'trong', 'tieu',
    'uy', 'va', 'yeu', 'nguoi', 'biec', 'giong', 'con', 'doc', 'dong', 'du',
    'duong', 'hien', 'hoang', 'hong', 'mai', 'nam', 'nu', 'sang', 'toi',
    'thang', 'tuan', 'tu', 'xuan', 'anh', 'em',
  ]);
  const tokens = lower
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return tokens.filter((word) => vietnameseWords.has(word)).length >= 2;
}

function cleanDuplicateParenthesis(title: string): string {
  const trimmed = title.trim();
  const match = trimmed.match(/^(.+?)\s*\((.+?)\)$/u);
  if (match) {
    const left = match[1].trim();
    const right = match[2].trim();
    if (normalizeForIdentity(left) === normalizeForIdentity(right)) return left;
  }
  return trimmed;
}

function isVolumeAnnotation(text: string): boolean {
  return /^(?:tập|quyển|phần|cuốn|vol(?:ume)?|part|book|chapter)\b/i.test(text.trim());
}

export function normalizeTitleForInputLanguage(title: string, inputTitle: string): string {
  const cleanedTitle = cleanDuplicateParenthesis(title);
  const cleanedInput = cleanDuplicateParenthesis(inputTitle);
  if (!cleanedTitle || !cleanedInput) return cleanedTitle || cleanedInput;

  const inputParts = cleanedInput.match(/^(.+?)\s*\(([^()]*)\)$/u);
  const inputPrimary = inputParts?.[1].trim() || cleanedInput;
  const inputIsVietnamese = hasVietnameseTitleSignals(inputPrimary);

  if (!inputIsVietnamese) {
    const outputParts = cleanedTitle.match(/^(.+?)\s*\(([^()]*)\)$/u);
    if (!outputParts) return cleanedTitle;
    const left = outputParts[1].trim();
    const right = outputParts[2].trim();
    if (hasVietnameseTitleSignals(right) && !hasVietnameseTitleSignals(left)) {
      return `${cleanedInput} (${right})`;
    }
    return cleanedTitle;
  }

  const canonicalInput = inputParts?.[1].trim() || cleanedInput;
  const outputParts = cleanedTitle.match(/^(.+?)\s*\(([^()]*)\)$/u);
  if (!outputParts) {
    return hasVietnameseTitleSignals(cleanedTitle)
      ? cleanedTitle
      : canonicalInput;
  }

  const left = outputParts[1].trim();
  const right = outputParts[2].trim();
  const leftVietnamese = hasVietnameseTitleSignals(left);
  const rightVietnamese = hasVietnameseTitleSignals(right);

  if (leftVietnamese && !rightVietnamese) {
    if (isVolumeAnnotation(right)) {
      const base = normalizeForIdentity(left) === normalizeForIdentity(canonicalInput)
        ? canonicalInput
        : left;
      return `${base} (${right})`;
    }
    return canonicalInput;
  }
  if (!leftVietnamese && rightVietnamese) {
    return normalizeForIdentity(right) === normalizeForIdentity(canonicalInput)
      ? canonicalInput
      : right;
  }
  if (!leftVietnamese && !rightVietnamese) return canonicalInput;
  return cleanedTitle;
}
