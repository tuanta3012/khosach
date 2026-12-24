import { BookRecord, DraftBookItem, NORMALIZE_FIELD_KEYS } from '../types';
import {
  getMetadataDisplayValue,
  mergeMetadataCategory,
  mergeMetadataText,
} from './metadataSentinel';

/**
 * Loại bỏ dấu tiếng Việt để tìm kiếm không dấu siêu tốc và chính xác
 */
export function removeVietnameseTones(str: string): string {
  if (!str) return '';
  str = str.toLowerCase();
  str = str.replace(/à|á|ạ|ả|ã|â|ầ|ấ|ậ|ẩ|ẫ|ă|ằ|ắ|ặ|ẳ|ẵ/g, 'a');
  str = str.replace(/è|é|ẹ|ẻ|ẽ|ê|ề|ế|ệ|ể|ễ/g, 'e');
  str = str.replace(/ì|í|ị|ỉ|ĩ/g, 'i');
  str = str.replace(/ò|ó|ọ|ỏ|õ|ô|ồ|ố|ộ|ổ|ỗ|ơ|ờ|ớ|ợ|ở|ỡ/g, 'o');
  str = str.replace(/ù|ú|ụ|ủ|ũ|ư|ừ|ứ|ự|ử|ữ/g, 'u');
  str = str.replace(/ỳ|ý|ỵ|ỷ|ỹ/g, 'y');
  str = str.replace(/đ/g, 'd');
  // Kết hợp các ký tự đặc biệt
  str = str.replace(/[\u0300\u0301\u0303\u0309\u0323]/g, '');
  str = str.replace(/[\u02C6\u0306\u031B]/g, '');
  return str.trim();
}

/**
 * Chuẩn hóa chuỗi giữ nguyên ký tự Unicode (Tiếng Trung, Nhật, Hàn, Anh...)
 * Tự động đồng nhất biến thể chính tả tiếng Việt (i/y, qui/quy)
 */
export function normalizeForComparison(raw: string): string {
  if (!raw) return '';
  const noDau = removeVietnameseTones(raw);
  // Giữ nguyên các ký tự chữ cái Unicode (\p{L}), số (\p{N}) và khoảng trắng
  let cleaned = noDau.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  // Đồng nhất biến thể i/y tiếng Việt: ki/ky, li/ly, mi/my, ti/ty, si/sy, vi/vy, hi/hy, di/dy
  cleaned = cleaned.replace(/\b([klmstvhd])y\b/g, '$1i');
  // Đồng nhất qui/quy -> quy
  cleaned = cleaned.replace(/\bqui\b/g, 'quy');
  return cleaned;
}

/**
 * Tính khoảng cách Levenshtein giữa 2 chuỗi (tối ưu bộ nhớ O(min(m, n)), không cấp phát ma trận 2D)
 */
export function levenshteinDistance(s1: string, s2: string): number {
  if (s1 === s2) return 0;
  let a = s1;
  let b = s2;
  if (a.length < b.length) {
    a = s2;
    b = s1;
  }
  const m = a.length;
  const n = b.length;
  if (n === 0) return m;

  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      let best = del < ins ? del : ins;
      if (sub < best) best = sub;
      curr[j] = best;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function rawNormalizedSimilarity(s1: string, s2: string): number {
  if (!s1 && !s2) return 1.0;
  if (!s1 || !s2) return 0.0;
  if (s1 === s2) return 1.0;
  const maxLen = Math.max(s1.length, s2.length);
  if (maxLen === 0) return 1.0;
  return 1 - levenshteinDistance(s1, s2) / maxLen;
}

/**
 * Tính độ tương đồng giữa 2 chuỗi (0.0 đến 1.0) - Hỗ trợ đa ngôn ngữ
 */
export function stringSimilarity(str1: string, str2: string): number {
  const s1 = normalizeForComparison(str1);
  const s2 = normalizeForComparison(str2);
  return rawNormalizedSimilarity(s1, s2);
}

/**
 * Chuẩn hóa số tập thành chuỗi định danh duy nhất (ví dụ: "Tập 1", "Tập I", "Vol 1" -> "1")
 */
export function canonicalizeVolume(rawVol: string): string {
  if (!rawVol) return '';
  const v = rawVol.toLowerCase().trim();

  // Roman numerals: I -> 1, II -> 2, etc. (chỉ xét từ 1 đến 20)
  const romanMap: Record<string, string> = {
    i: '1',
    ii: '2',
    iii: '3',
    iv: '4',
    v: '5',
    vi: '6',
    vii: '7',
    viii: '8',
    ix: '9',
    x: '10',
    xi: '11',
    xii: '12',
    xiii: '13',
    xiv: '14',
    xv: '15',
    xvi: '16',
    xvii: '17',
    xviii: '18',
    xix: '19',
    xx: '20',
  };
  if (romanMap[v]) return romanMap[v];

  const wordMap: Record<string, string> = {
    mot: '1',
    nhat: '1',
    hai: '2',
    nhi: '2',
    ba: '3',
    tam: '3',
    bon: '4',
    tu: '4',
    nam: '5',
    ngu: '5',
    sau: '6',
    luc: '6',
    bay: '7',
    that: '7',
    bat: '8',
    chin: '9',
    cuu: '9',
    muoi: '10',
  };
  if (wordMap[v]) return wordMap[v];

  // Nếu là số: loại bỏ số 0 ở đầu (01 -> 1)
  if (/^\d+$/.test(v)) {
    const num = parseInt(v, 10);
    // Nếu là năm (>= 1800) -> KHÔNG PHẢI SỐ TẬP!
    if (num >= 1800) return '';
    return String(num);
  }

  if (v === 'thuong' || v === 'ha' || v === 'trung') {
    return v;
  }

  return v;
}

/**
 * Bóc tách thông tin tập, ấn bản, và tên sách gốc sạch sẽ
 */
export function extractBookMetadata(rawTitle: string): {
  cleanTitle: string;
  volume: string | null;
  seriesPrefix: string | null;
  seriesSubtitle: string | null;
  editionNote: string | null;
} {
  if (!rawTitle) {
    return { cleanTitle: '', volume: null, seriesPrefix: null, seriesSubtitle: null, editionNote: null };
  }

  let title = rawTitle.trim();
  let volume: string | null = null;
  let editionNote: string | null = null;

  // 1. Bóc tách và loại bỏ các ghi chú tái bản / năm xuất bản / định dạng bìa trong ngoặc đơn hoặc ngoặc vuông
  // Ví dụ: (Tái bản 2023), (2021), [Bìa cứng], (NXB Kim Đồng), (Bản dịch mới), (Bộ 3 cuốn)
  const editionRegex = /[\(\[]\s*(?:tái bản|tai ban|nxb|in lần|in lan|năm|nam|bìa|bia|khổ|kho|bản dịch|ban dich|trọn bộ|tron bo|boxset|đặc biệt|dac biet|kèm|kem|\d{4})[^)\]]*[\)\]]/gi;
  const editionMatches = title.match(editionRegex);
  if (editionMatches) {
    editionNote = editionMatches.join(' ');
    title = title.replace(editionRegex, ' ').trim();
  }

  // Loại bỏ các năm xuất bản đứng lẻ ở cuối tiêu đề: ví dụ " - 2022", " 2020", " [2021]"
  title = title.replace(/(?:[-–—\s,]+)\b(19\d\d|20\d\d)\b\s*$/g, '').trim();

  // Chuẩn hóa dấu gạch ngang
  const normTitle = removeVietnameseTones(title).toLowerCase().replace(/[–—−]/g, '-');

  // 2. Nhận diện từ khóa tập rõ ràng: tập, vol, volume, quyển, phần, cuốn, part, book, hồi, bộ, đợt
  // Ví dụ: "Tập 1", "Tập I", "Vol. 2", "Phần 3", "Quyển Thượng", "Tập một"
  const keywordRegex = /\b(?:tap|vol(?:ume)?|quyen|phan|cuon|part|book|hoi|bo|dot|season|ss)\s*(?:so\s*)?([0-9]+|[ivxlcdm]+|thuong|trung|ha|mot|hai|ba|bon|nam|sau|bay|tam|chin|muoi)\b/i;
  const matchKeyword = normTitle.match(keywordRegex);

  if (matchKeyword) {
    const rawVol = matchKeyword[1];
    const canon = canonicalizeVolume(rawVol);
    if (canon) {
      volume = canon;
      // Xóa phần tập ra khỏi title
      const origKeywordRegex = /(?:[-–—\s,(:/[]+)?\b(?:t[aậ]p|vol(?:ume)?|quy[eể]n|ph[aầ]n|cu[oố]n|part|book|h[oồ]i|b[oộ]|đ[oợ]t|season|ss)\s*(?:s[oố]\s*)?(?:[0-9]+|[ivxlcdm]+|th[uư][oợ]ng|trung|h[aạ]|m[oộ]t|hai|ba|b[oố]n|n[aă]m|s[aá]u|b[aả]y|t[aá]m|ch[ií]n|m[uư][oờ]i)\b[\)\]]?/i;
      title = title.replace(origKeywordRegex, ' ').trim();
    }
  } else {
    // 3. Nhận diện ký hiệu viết tắt ở cuối tiêu đề: ví dụ " - T1", " - T.2", " - Q1", " - P1", " - Vol 1", " #1", " - 1", " - 2"
    // Chú ý: [0-9]{1,2} chỉ lấy số từ 1 đến 99, TUYỆT ĐỐI không lấy năm 2023!
    const shorthandRegex = /(?:[-–—\s,(:/[]+)(?:t|q|v|p|b|vol)?\.?\s*#?\s*([0-9]{1,2}|[ivxlcdm]{1,5})\s*[\)\]]?$/i;
    const matchShorthand = normTitle.match(shorthandRegex);
    if (matchShorthand) {
      const rawVol = matchShorthand[1];
      const canon = canonicalizeVolume(rawVol);
      if (canon) {
        volume = canon;
        title = title.replace(/(?:[-–—\s,(:/[]+)(?:t|q|v|p|b|vol)?\.?\s*#?\s*(?:[0-9]{1,2}|[ivxlcdm]{1,5})\s*[\)\]]?$/i, ' ').trim();
      }
    }
  }

  // Dọn dẹp dấu câu thừa ở cuối tiêu đề sau khi bóc tách tập
  title = title.replace(/[-–—\s,(:/[\]]+$/, '').replace(/^[-–—\s,(:/[\]]+/, '').trim();

  // 4. Phân tích Series Prefix & Subtitle:
  // Ví dụ: "Harry Potter và Hòn đá Phù thủy", "Chúa tể những chiếc nhẫn: Hai tòa tháp", "Sapiens - Lược sử loài người"
  let seriesPrefix: string | null = null;
  let seriesSubtitle: string | null = null;

  // Dấu phân cách: " - ", ": ", " – ", " — "
  const separatorMatch = title.match(/^(.*?)\s*[-–—:]\s*(.*)$/);
  if (separatorMatch && separatorMatch[1].trim().length >= 3 && separatorMatch[2].trim().length >= 2) {
    const rawPrefix = separatorMatch[1].trim();
    const rawSub = separatorMatch[2].trim();
    const normSub = removeVietnameseTones(rawSub.toLowerCase());

    // Nếu vế sau chỉ là tên NXB, tác giả phụ, định dạng bìa, năm, hoặc ghi chú tái bản:
    // Hãy gọt bỏ khỏi cleanTitle thay vì coi đó là series subtitle để tránh bẫy không trùng
    const isPublisherOrAuthorOrEdition =
      /^(?:nxb|nha xuat ban|kim dong|tre|nha nam|first news|alpha|thai ha|van hoc|lao dong|the gioi|thanh nien|phu nu|dinh ti|hoi nha van|hong duc|dan tri|tong hop)\b/i.test(normSub) ||
      /^(?:tai ban|in lan|bia cung|bia mem|tron bo|boxset|ban dich|dac biet|sach giay|ebook|audio|\d{4})\b/i.test(normSub) ||
      /^(?:tac gia|tg|dich gia|nguoi dich|bien dich|chu bien)\b/i.test(normSub);

    if (isPublisherOrAuthorOrEdition) {
      editionNote = editionNote ? `${editionNote} ${rawSub}` : rawSub;
      title = rawPrefix;
    } else {
      seriesPrefix = rawPrefix;
      seriesSubtitle = rawSub;
    }
  }

  return {
    cleanTitle: title || rawTitle.trim(),
    volume,
    seriesPrefix,
    seriesSubtitle,
    editionNote,
  };
}

/**
 * Tương thích ngược: Trích xuất thông tin tập (Tập 1, Tập 2, Vol, Phần, Quyển...)
 */
export function extractVolumeInfo(rawTitle: string): { volume: string | null; cleanTitle: string } {
  const meta = extractBookMetadata(rawTitle);
  return { volume: meta.volume, cleanTitle: meta.cleanTitle };
}

/**
 * Lược bỏ chức danh, dịch giả, vai trò, nhà xuất bản dính trong tên tác giả
 */
export function cleanAuthorName(author?: string): string {
  if (!author) return '';
  let a = author.trim();
  // Lược bỏ danh xưng học hàm, tiền tố
  a = a.replace(/^(?:BS\.|ThS\.|TS\.|GS\.|Bác sĩ|Thạc sĩ|Tiến sĩ|Giáo sư|Dr\.|Prof\.)\s+/i, '');
  // Lược bỏ ghi chú dịch giả, chủ biên ở đầu hoặc cuối
  a = a.replace(/^(?:Dịch giả|Biên dịch|Người dịch|Nhóm dịch|Chủ biên)\s*[:\-–—]\s*/i, '');
  a = a.replace(/\s*\(?(?:chủ biên|biên dịch|dịch giả|tuyển chọn|cb|dịch|người dịch|nhóm dịch)\)?$/i, '');
  // Lược bỏ tên NXB / đơn vị liên kết nếu dính vào tên tác giả
  a = a.replace(/\s*[-–—|]\s*(?:NXB|Nhà xuất bản|Nhã Nam|First News|Alpha Books|Kim Đồng|Trẻ|Thái Hà).*$/i, '');
  return a.trim();
}

/**
 * So sánh 2 tên tác giả xem có phải cùng 1 người hay tương thích không
 * Hỗ trợ: viết tắt (J. Paul vs Jean Paul), đảo họ tên (Paul Jean vs Jean Paul),
 * viết tắt kết hợp đảo thứ tự (P. Jean vs Jean Paul), tên nước ngoài / tên Việt Nam.
 */
export function areAuthorsCompatible(
  author1?: string,
  author2?: string
): { compatible: boolean; confidence: number; isKnownDifferent: boolean } {
  const c1 = cleanAuthorName(author1);
  const c2 = cleanAuthorName(author2);
  const a1 = normalizeForComparison(c1);
  const a2 = normalizeForComparison(c2);

  // 1. Nếu một trong 2 chưa có tác giả hoặc là khuyết danh -> Tương thích
  const isAnonymous1 = !a1 || a1 === 'khuyet danh' || a1 === 'chua ro' || a1 === 'nhieu tac gia' || a1 === 'unknown' || a1 === 'dang cap nhat';
  const isAnonymous2 = !a2 || a2 === 'khuyet danh' || a2 === 'chua ro' || a2 === 'nhieu tac gia' || a2 === 'unknown' || a2 === 'dang cap nhat';

  if (isAnonymous1 || isAnonymous2) {
    return { compatible: true, confidence: 0.5, isKnownDifferent: false };
  }

  // 2. Tên giống hệt nhau
  if (a1 === a2) {
    return { compatible: true, confidence: 1.0, isKnownDifferent: false };
  }

  // 3. Tác giả này là tiền tố hoặc chứa trọn vẹn tác giả kia (ví dụ do dính thể loại từ PDF: "Alexander Belyaev Khoa học viễn tưởng" vs "Alexander Belyaev")
  if (a1.length >= 3 && a2.length >= 3) {
    if (a1.startsWith(a2) || a2.startsWith(a1) || a1.includes(a2) || a2.includes(a1)) {
      return { compatible: true, confidence: 0.92, isKnownDifferent: false };
    }
  }

  const words1 = a1.split(/\s+/).filter(Boolean);
  const words2 = a2.split(/\s+/).filter(Boolean);

  // 4. ĐẢO THỨ TỰ HỌ TÊN (Name Inversion): ví dụ "jean paul" vs "paul jean", "nguyen nhat anh" vs "anh nguyen nhat"
  const sorted1 = [...words1].sort().join(' ');
  const sorted2 = [...words2].sort().join(' ');
  if (sorted1 === sorted2) {
    return { compatible: true, confidence: 0.95, isKnownDifferent: false };
  }

  // 5. VIẾT TẮT CHỮ CÁI ĐẦU (Initials Matching) & ĐẢO VỊ TRÍ:
  // Ví dụ: "jean paul" vs "j paul", "jean paul" vs "paul j", "jean paul" vs "p jean"
  if (words1.length >= 2 && words2.length >= 2) {
    // Thử ghép cặp theo thứ tự thẳng (Straight Initials)
    const matchesStraight = (wA: string[], wB: string[]) => {
      if (wA.length !== wB.length) return false;
      return wA.every((wordA, i) => {
        const wordB = wB[i];
        if (wordA === wordB) return true;
        if ((wordA.length === 1 && wordB.startsWith(wordA)) || (wordB.length === 1 && wordA.startsWith(wordB))) {
          return true;
        }
        return false;
      });
    };

    // Thử ghép cặp khi đảo vị trí từ (Permuted Initials, ví dụ: "p jean" vs "jean paul")
    const matchesPermuted = (wA: string[], wB: string[]) => {
      if (wA.length !== wB.length) return false;
      const unusedB = [...wB];
      for (const wordA of wA) {
        const idx = unusedB.findIndex((wordB) => {
          if (wordA === wordB) return true;
          if ((wordA.length === 1 && wordB.startsWith(wordA)) || (wordB.length === 1 && wordA.startsWith(wordB))) {
            return true;
          }
          return false;
        });
        if (idx === -1) return false;
        unusedB.splice(idx, 1);
      }
      return unusedB.length === 0;
    };

    if (matchesStraight(words1, words2) || matchesPermuted(words1, words2)) {
      return { compatible: true, confidence: 0.90, isKnownDifferent: false };
    }
  }

  // 6. Trường hợp 1 bên chỉ ghi Họ hoặc Tên (ví dụ "Rowling" vs "J. K. Rowling" hoặc "Carnegie" vs "Dale Carnegie")
  if (words1.length === 1 || words2.length === 1) {
    const singleWord = words1.length === 1 ? words1[0] : words2[0];
    const multiWords = words1.length === 1 ? words2 : words1;
    if (singleWord.length >= 3 && multiWords.includes(singleWord)) {
      return { compatible: true, confidence: 0.85, isKnownDifferent: false };
    }
  }

  // 7. Độ tương đồng chuỗi tổng thể
  const sim = stringSimilarity(a1, a2);
  if (sim >= 0.70) {
    return { compatible: true, confidence: sim, isKnownDifferent: false };
  }

  // Rõ ràng là 2 tác giả khác nhau (ví dụ: Trần Trọng Kim vs Đào Duy Anh)
  return { compatible: false, confidence: sim, isKnownDifferent: true };
}

/**
 * Thuật toán kiểm tra trùng lặp sách thông minh chuẩn xác cao (High-Precision Smart Deduplicator)
 */
export function isTrueDuplicate(
  bookA: { title: string; author?: string; publisher?: string },
  bookB: { title: string; author?: string; publisher?: string }
): { isDuplicate: boolean; score: number; reason: string } {
  if (!bookA.title || !bookB.title) {
    return { isDuplicate: false, score: 0, reason: 'Thiếu tên sách' };
  }

  // 1. KIỂM TRA TÁC GIẢ: Nếu cả 2 cuốn đều có tác giả và là 2 tác giả KHÁC HẲN NHAU -> TUYỆT ĐỐI KHÔNG TRÙNG!
  const authorCheck = areAuthorsCompatible(bookA.author, bookB.author);
  if (authorCheck.isKnownDifferent) {
    return {
      isDuplicate: false,
      score: 0,
      reason: `Khác tác giả: "${bookA.author}" vs "${bookB.author}"`,
    };
  }

  // 2. BÓC TÁCH METADATA (TẬP, NĂM, PHỤ ĐỀ)
  const metaA = extractBookMetadata(bookA.title);
  const metaB = extractBookMetadata(bookB.title);

  // 3. BẢO VỆ SÁCH NHIỀU TẬP (Multi-volume Series Protection):
  // - Nếu cả 2 cuốn đều có số tập và số tập KHÁC NHAU (Tập 1 vs Tập 2, Thượng vs Hạ, I vs II) -> TUYỆT ĐỐI KHÔNG TRÙNG!
  if (metaA.volume && metaB.volume && metaA.volume !== metaB.volume) {
    return {
      isDuplicate: false,
      score: 0,
      reason: `Khác tập: Tập ${metaA.volume} vs Tập ${metaB.volume}`,
    };
  }

  // - Nếu một cuốn là tập 2 trở lên (hoặc Trung/Hạ) và cuốn kia là tập 1 hoặc không ghi số tập -> TUYỆT ĐỐI KHÔNG TRÙNG!
  const isLaterVol = (v: string | null) => v !== null && v !== '1' && v !== 'thuong';
  if ((isLaterVol(metaA.volume) && !metaB.volume) || (isLaterVol(metaB.volume) && !metaA.volume)) {
    return {
      isDuplicate: false,
      score: 0,
      reason: `Một cuốn là phần tiếp theo (${metaA.volume || metaB.volume}), cuốn kia không ghi tập`,
    };
  }

  // 4. KIỂM TRA CÙNG SERIES NHƯNG KHÁC TỰA CON / PHỤ ĐỀ
  // Ví dụ:
  // "Harry Potter và Hòn đá Phù thủy" vs "Harry Potter và Phòng chứa Bí mật"
  // "Lịch sử văn minh: Ấn Độ" vs "Lịch sử văn minh: Ả Rập"
  // "Chúa tể những chiếc nhẫn: Đoàn hộ nhẫn" vs "Chúa tể những chiếc nhẫn: Hai tòa tháp"
  const normCleanA = normalizeForComparison(metaA.cleanTitle);
  const normCleanB = normalizeForComparison(metaB.cleanTitle);

  // Kiểm tra nếu có phân cách "Series: Subtitle" hoặc "Series - Subtitle"
  if (metaA.seriesPrefix && metaB.seriesPrefix) {
    const prefixSim = stringSimilarity(metaA.seriesPrefix, metaB.seriesPrefix);
    if (prefixSim >= 0.85) {
      if (metaA.seriesSubtitle && metaB.seriesSubtitle) {
        const subSim = stringSimilarity(metaA.seriesSubtitle, metaB.seriesSubtitle);
        if (subSim < 0.6) {
          return {
            isDuplicate: false,
            score: 0,
            reason: `Cùng bộ "${metaA.seriesPrefix}" nhưng khác tựa con: "${metaA.seriesSubtitle}" vs "${metaB.seriesSubtitle}"`,
          };
        }
      }
    }
  }

  // Kiểm tra trường hợp Harry Potter hoặc series có tiền tố dài chung (> 12 ký tự)
  const wordsA = normCleanA.split(' ');
  const wordsB = normCleanB.split(' ');

  let commonPrefixWords = 0;
  while (
    commonPrefixWords < wordsA.length &&
    commonPrefixWords < wordsB.length &&
    wordsA[commonPrefixWords] === wordsB[commonPrefixWords]
  ) {
    commonPrefixWords++;
  }

  if (commonPrefixWords >= 2) {
    const restA = wordsA.slice(commonPrefixWords).join(' ');
    const restB = wordsB.slice(commonPrefixWords).join(' ');
    if (restA.length >= 4 && restB.length >= 4) {
      const restSim = stringSimilarity(restA, restB);
      if (restSim < 0.5) {
        return {
          isDuplicate: false,
          score: 0,
          reason: `Cùng tựa đề tiền tố nhưng nội dung sau khác biệt: "${restA}" vs "${restB}"`,
        };
      }
    }
  }

  // 5. BẪY CHUỖI CON & BẢN GHI PHỤ ĐỀ / TIỀN TỐ (PREFIX / SUFFIX MATCH):
  // Ví dụ 1 (Suffix): "Tottochan bên cửa sổ – truyện thiếu nhi..." vs "Tottochan bên cửa sổ"
  // Ví dụ 2 (Prefix/Năm): "1941 – Những khám phá mới về Châu Mỹ..." vs "Những khám phá mới về Châu Mỹ..."
  if (normCleanA !== normCleanB) {
    const isSubstring = normCleanA.includes(normCleanB) || normCleanB.includes(normCleanA);
    if (isSubstring) {
      const shortStr = normCleanA.length < normCleanB.length ? normCleanA : normCleanB;
      const longStr = normCleanA.length < normCleanB.length ? normCleanB : normCleanA;
      const shortBook = normCleanA.length < normCleanB.length ? bookA : bookB;
      const longBook = normCleanA.length < normCleanB.length ? bookB : bookA;

      const shortTokens = shortStr.split(/\s+/).filter(Boolean);
      if (shortStr.length >= 8 && shortTokens.length >= 2 && authorCheck.compatible) {
        const rawLong = (longBook.title || '').trim();
        const rawShort = (shortBook.title || '').trim();

        // TH 1: Tiêu đề dài bắt đầu bằng tiêu đề ngắn (Phụ đề / thông tin ấn bản phía sau)
        // Ví dụ: "Tottochan bên cửa sổ – truyện..." vs "Tottochan bên cửa sổ"
        if (longStr.startsWith(shortStr)) {
          const remainder = longStr.slice(shortStr.length).trim();
          const hasSeparator = /[-–—:/(]/.test(rawLong.slice(rawShort.length)) || /^[–—\-:/(]/.test(remainder);
          const stopWords = new Set(['tap', 'quyen', 'phan', 'cuon', 'vol', 'nxb', 'ban', 'sach', 'nam', 'in', 'dich', 'tai', 'truyen', 'tieu', 'thuyet']);
          const diffWords = remainder.split(/\s+/).filter(w => !stopWords.has(w) && w.length >= 2);

          if (hasSeparator || diffWords.length === 0) {
            return {
              isDuplicate: true,
              score: 92,
              reason: 'Một bản ghi chứa tựa đề gốc có thêm phụ đề hoặc thông tin ấn bản phía sau',
            };
          }
        }

        // TH 2: Tiêu đề dài kết thúc bằng tiêu đề ngắn (Mã số / Năm / Tựa đề tiếng Anh / Tiền tố phía trước)
        // Ví dụ: "1941 – Những khám phá mới về Châu Mỹ..." vs "Những khám phá mới về Châu Mỹ..."
        if (longStr.endsWith(shortStr)) {
          const prefixPart = longStr.slice(0, longStr.length - shortStr.length).trim();
          const rawPrefixPart = rawLong.slice(0, rawLong.length - rawShort.length);
          const hasSeparator = /[-–—:/(]/.test(rawPrefixPart) || /[-–—:/(]$/.test(prefixPart);
          const isNumericOrShortPrefix = /^\d+$/.test(prefixPart) || prefixPart.length <= 10;

          if (hasSeparator || isNumericOrShortPrefix) {
            return {
              isDuplicate: true,
              score: 92,
              reason: 'Một bản ghi chứa tựa đề gốc có thêm mã số/năm/tiền tố phía trước',
            };
          }
        }
      }
    }
  }

  // 6. SO SÁNH ĐỘ TƯƠNG ĐỒNG THỰC SỰ TRÊN CLEAN TITLE
  // 1. Clean Title giống hệt nhau sau khi chuẩn hóa (100%) -> TRÙNG
  if (normCleanA === normCleanB && normCleanA.length > 0) {
    return {
      isDuplicate: true,
      score: 100,
      reason: 'Tên sách hoàn toàn trùng khớp',
    };
  }

  // 2. Trùng tên chính sau khi lược bỏ toàn bộ phần trong ngoặc đơn/ngoặc vuông (như phụ đề song ngữ)
  const noParensA = normalizeForComparison(metaA.cleanTitle.replace(/\(.*?\)/g, '').replace(/\[.*?\]/g, ''));
  const noParensB = normalizeForComparison(metaB.cleanTitle.replace(/\(.*?\)/g, '').replace(/\[.*?\]/g, ''));
  if (noParensA && noParensB && noParensA === noParensB && noParensA.length >= 4) {
    return {
      isDuplicate: true,
      score: 98,
      reason: 'Trùng tên chính (khác biệt phụ đề trong ngoặc)',
    };
  }

  // 3. Kiểm tra tên trong ngoặc khớp tên cuốn kia (ví dụ: "The Alchemist" vs "Nhà Giả Kim (The Alchemist)")
  const parenMatchA = metaA.cleanTitle.match(/\((.*?)\)/)?.[1];
  const parenMatchB = metaB.cleanTitle.match(/\((.*?)\)/)?.[1];
  if (parenMatchA && normalizeForComparison(parenMatchA) === normCleanB && normCleanB.length >= 4) {
    return {
      isDuplicate: true,
      score: 95,
      reason: 'Trùng tên tiếng nước ngoài trong ngoặc',
    };
  }
  if (parenMatchB && normalizeForComparison(parenMatchB) === normCleanA && normCleanA.length >= 4) {
    return {
      isDuplicate: true,
      score: 95,
      reason: 'Trùng tên tiếng nước ngoài trong ngoặc',
    };
  }

  // 4. KIỂM TRA CHÍNH TẢ CẤP ĐỘ TỪ (Word-Level Integrity):
  const tokensA = normCleanA.split(/\s+/).filter(Boolean);
  const tokensB = normCleanB.split(/\s+/).filter(Boolean);

  // Nếu số lượng từ bằng nhau (tối thiểu 2 từ)
  if (tokensA.length === tokensB.length && tokensA.length >= 2) {
    let diffWordCount = 0;
    let diffWordA = '';
    let diffWordB = '';

    for (let i = 0; i < tokensA.length; i++) {
      const wA = tokensA[i];
      const wB = tokensB[i];

      if (wA !== wB) {
        // Chấp nhận lỗi gõ phím nhỏ nếu khoảng cách gõ sai đúng 1 ký tự (kể cả từ 3-5 ký tự như 'ngia'/'nghia', 'qui'/'quy')
        const isMinorTypo = levenshteinDistance(wA, wB) <= 1 || (wA.length >= 5 && wB.length >= 5 && levenshteinDistance(wA, wB) <= 2);
        if (isMinorTypo) {
          diffWordCount++;
          diffWordA = wA;
          diffWordB = wB;
        } else {
          diffWordCount += 2; // Khác biệt từ ngữ lớn hơn
        }
      }
    }

    if (diffWordCount === 1 && authorCheck.compatible && authorCheck.confidence >= 0.7) {
      return {
        isDuplicate: true,
        score: 92,
        reason: `Trùng tên sách (sai khác nhẹ 1 ký tự: "${diffWordA}" vs "${diffWordB}")`,
      };
    }
  }

  // 5. TRƯỜNG HỢP CÙNG TÁC GIẢ & CHÊNH LỆCH ĐÚNG 1 TỪ BỔ TRỢ / TỪ NỐI:
  // Ví dụ thực tế: "Nhật ký làm bánh" vs "Nhật ký học làm bánh" (Linh Trang)
  if (
    authorCheck.compatible &&
    authorCheck.confidence >= 0.7 &&
    Math.abs(tokensA.length - tokensB.length) === 1
  ) {
    const shortTokens = tokensA.length < tokensB.length ? tokensA : tokensB;
    const longTokens = tokensA.length < tokensB.length ? tokensB : tokensA;

    if (shortTokens.length >= 3) {
      let diffIdx = -1;
      let sIdx = 0;
      for (let lIdx = 0; lIdx < longTokens.length; lIdx++) {
        if (sIdx < shortTokens.length && longTokens[lIdx] === shortTokens[sIdx]) {
          sIdx++;
        } else if (diffIdx === -1) {
          diffIdx = lIdx;
        } else {
          diffIdx = -2;
          break;
        }
      }

      if (sIdx === shortTokens.length && diffIdx !== -2) {
        const extraWord = longTokens[diffIdx >= 0 ? diffIdx : longTokens.length - 1];
        // Nếu từ thừa là số thứ tự hoặc từ chỉ tập/series (1, 2, tap, phan, vol, i, ii...) -> Không phải trùng
        const isVolOrNumber = /^\d+$/.test(extraWord) || ['tap', 'phan', 'vol', 'quyen', 'thuong', 'ha', 'trung', 'cuon', 'i', 'ii', 'iii', 'iv', 'v'].includes(extraWord);
        if (!isVolOrNumber) {
          return {
            isDuplicate: true,
            score: 88,
            reason: `Cùng tác giả, tên sách chỉ thêm 1 từ bổ trợ ("${extraWord}")`,
          };
        }
      }
    }
  }

  // 6. SO SÁNH TỔNG THỂ ĐỘ TƯƠNG ĐỒNG CHUỖI & ĐỘ PHỦ TỪ KHÓA (Comprehensive Fuzzy & Token Overlap Fallback)
  // Bắt các trường hợp đảo từ, thêm từ mô tả phụ ("bản dịch mới", "ấn bản đặc biệt",...)
  if (authorCheck.compatible && normCleanA.length >= 4 && normCleanB.length >= 4) {
    const overallSim = stringSimilarity(normCleanA, normCleanB);

    // Tính Jaccard Token Overlap
    const setA = new Set(tokensA);
    const setB = new Set(tokensB);
    let intersectionCount = 0;
    for (const t of setA) {
      if (setB.has(t)) intersectionCount++;
    }
    const unionCount = new Set([...tokensA, ...tokensB]).size;
    const jaccard = unionCount > 0 ? intersectionCount / unionCount : 0;

    // Nếu tương đồng chuỗi >= 82% hoặc (độ phủ từ Jaccard >= 75% và tương đồng chuỗi >= 70%)
    if (overallSim >= 0.82 || (jaccard >= 0.75 && overallSim >= 0.70)) {
      const matchScore = Math.round(Math.max(overallSim, jaccard) * 100);
      return {
        isDuplicate: true,
        score: matchScore,
        reason: `Độ tương đồng cao (${matchScore}%) giữa "${metaA.cleanTitle}" và "${metaB.cleanTitle}"`,
      };
    }
  }

  // MỌI TRƯỜNG HỢP CÒN LẠI: TUYỆT ĐỐI KHÔNG COI LÀ TRÙNG!
  return {
    isDuplicate: false,
    score: 0,
    reason: 'Hai cuốn sách khác nhau',
  };
}

/**
 * Kiểm tra xem 1 bản ghi sách mới có bị trùng với kho sách hiện tại hay không
 */
export function checkDuplicateBook(
  item: { title: string; author?: string; publisher?: string },
  existingBooks: BookRecord[],
  threshold = 0.75
): { isDuplicate: boolean; matchedBook?: BookRecord; score: number; reason?: string } {
  if (!item.title || !existingBooks || existingBooks.length === 0) {
    return { isDuplicate: false, score: 0 };
  }

  let bestMatch: BookRecord | undefined = undefined;
  let highestScore = 0;
  let matchReason = '';

  for (const book of existingBooks) {
    if (!book.title) continue;

    const res = isTrueDuplicate(
      { title: item.title, author: item.author, publisher: item.publisher },
      { title: book.title, author: book.author, publisher: book.publisher }
    );

    if (res.isDuplicate && res.score > highestScore) {
      highestScore = res.score;
      bestMatch = book;
      matchReason = res.reason;
    }
  }

  return {
    isDuplicate: highestScore >= (threshold * 100),
    matchedBook: highestScore >= (threshold * 100) ? bestMatch : undefined,
    score: highestScore,
    reason: matchReason,
  };
}

/**
 * Kiểm tra trùng lặp hàng loạt cho Draft Table
 */
export function flagDuplicateDrafts(
  drafts: DraftBookItem[],
  existingBooks: BookRecord[]
): DraftBookItem[] {
  return drafts.map((draft) => {
    const { isDuplicate, matchedBook, score } = checkDuplicateBook(
      { title: draft.title, author: draft.author, publisher: draft.publisher },
      existingBooks
    );
    return {
      ...draft,
      isDuplicate,
      duplicateMatchTitle: matchedBook ? `${matchedBook.title} (${matchedBook.author || 'Khuyết danh'})` : undefined,
      confidence: score,
    };
  });
}

/**
 * Tính điểm đầy đủ của bản ghi sách để ưu tiên giữ lại bản ghi có nhiều thông tin nhất
 */
export function calculateBookRichness(book: BookRecord): number {
  let score = 0;
  const title = (book.title || '').trim();
  const author = (book.author || '').trim();
  const category = getMetadataDisplayValue(book.category);
  const publisher = getMetadataDisplayValue(book.publisher);

  // Độ dài tựa đề (ưu tiên tựa đề đầy đủ không bị cắt cụt)
  score += Math.min(title.length, 40);
  if (/[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(title)) score += 5;

  // Tác giả chuẩn xác và ngắn gọn (1-4 từ) được điểm cao hơn tác giả bị dính thể loại
  if (author && author !== 'Khuyết danh' && author !== 'Chưa rõ') {
    const authorWords = author.split(/\s+/).length;
    if (authorWords <= 4) {
      score += 15;
    } else {
      score += 6;
    }
  }

  // Thể loại thực (khác rỗng và khác 'Chung')
  if (category && category !== 'Chung') {
    score += 10;
  }

  if (publisher && publisher.trim().length > 0) score += 5;
  if (book.is_ai_normalized) score += 5;
  if (getMetadataDisplayValue(book.cover_url)) score += 4;
  return score;
}

export interface ExactDuplicateMergeResult<T extends BookRecord> {
  books: T[];
  removedBooks: T[];
}

function isDuplicateProtectedBook(book: BookRecord, excludedBookIds: ReadonlySet<string>): boolean {
  return Boolean(
    book.is_ai_normalized ||
    book.ai_normalized_fields?.length ||
    ('pairedBookId' in book && book.pairedBookId) ||
    excludedBookIds.has(book.id),
  );
}

export function exactBookIdentityKey(book: Pick<BookRecord, 'title' | 'author'>): string | null {
  const title = normalizeForComparison(book.title || '');
  if (!title) return null;
  const normalizedAuthor = normalizeForComparison(book.author || '');
  const author = ['chua ro', 'khuyet danh', 'unknown', 'nhieu tac gia', 'dang cap nhat'].includes(normalizedAuthor)
    ? ''
    : normalizedAuthor;
  return `${title}:::${author}`;
}

export function isAiNormalizedPair(
  book: BookRecord,
  pairedBook: BookRecord | undefined,
): boolean {
  return Boolean(pairedBook && (book.is_ai_normalized || pairedBook.is_ai_normalized));
}

function getMatchingAiFields(
  merged: BookRecord,
  sources: readonly BookRecord[],
): BookRecord['ai_normalized_fields'] {
  return NORMALIZE_FIELD_KEYS.filter((field) =>
    sources.some((source) =>
      source.ai_normalized_fields?.includes(field) &&
      String(source[field] || '').trim() === String(merged[field] || '').trim(),
    ),
  );
}

export function deduplicateExactBooks<T extends BookRecord>(
  books: T[],
  comparePreference?: (left: T, right: T) => number,
  excludedBookIds: ReadonlySet<string> | string[] = [],
): ExactDuplicateMergeResult<T> {
  const groups = new Map<string, T[]>();
  const ungrouped: T[] = [];
  const excludedIds = excludedBookIds instanceof Set
    ? excludedBookIds
    : new Set(excludedBookIds);

  for (const book of books) {
    if (isDuplicateProtectedBook(book, excludedIds)) {
      ungrouped.push(book);
      continue;
    }
    const key = exactBookIdentityKey(book);
    if (!key) {
      ungrouped.push(book);
      continue;
    }
    const group = groups.get(key) || [];
    group.push(book);
    groups.set(key, group);
  }

  const compare = (left: T, right: T) => {
    const preferred = comparePreference?.(left, right) || 0;
    if (preferred) return preferred;
    if (Boolean(left.is_ai_normalized) !== Boolean(right.is_ai_normalized)) {
      return left.is_ai_normalized ? -1 : 1;
    }
    const richnessDifference = calculateBookRichness(right) - calculateBookRichness(left);
    if (richnessDifference) return richnessDifference;
    return (right.updated_at || 0) - (left.updated_at || 0);
  };
  const mergedByKey = new Map<string, T>();
  const removedBooks: T[] = [];

  for (const [key, group] of groups) {
    const ordered = [...group].sort(compare);
    const primary = ordered[0];
    if (ordered.length === 1) {
      mergedByKey.set(key, primary);
      continue;
    }

    const aiSource = ordered.find((book) => book.is_ai_normalized);
    const merged = { ...primary } as T;
    if (aiSource) {
      Object.assign(merged, {
        title: aiSource.title,
        author: aiSource.author,
        category: mergeMetadataCategory(aiSource.category, ...ordered.map((book) => book.category)),
        publisher: mergeMetadataText(aiSource.publisher, ...ordered.map((book) => book.publisher)),
        summary: mergeMetadataText(aiSource.summary, ...ordered.map((book) => book.summary)),
        cover_url: mergeMetadataText(aiSource.cover_url, ...ordered.map((book) => book.cover_url)),
        is_ai_normalized: true,
      });
      merged.ai_normalized_fields = getMatchingAiFields(merged, ordered);
    } else {
      for (const field of ['category', 'publisher', 'summary', 'cover_url'] as const) {
        if (!getMetadataDisplayValue(merged[field])) {
          const values = ordered.map((book) => book[field]);
          const value = field === 'category'
            ? mergeMetadataCategory(...values)
            : mergeMetadataText(...values);
          if (value) Object.assign(merged, { [field]: value });
        }
      }
      merged.is_ai_normalized = false;
      merged.ai_normalized_fields = [];
    }

    const createdAtValues = ordered
      .map((book) => book.created_at)
      .filter((value): value is number => typeof value === 'number' && value > 0);
    const updatedAtValues = ordered
      .map((book) => book.updated_at)
      .filter((value): value is number => typeof value === 'number' && value > 0);
    if (createdAtValues.length) merged.created_at = Math.min(...createdAtValues);
    if (updatedAtValues.length) merged.updated_at = Math.max(...updatedAtValues);

    mergedByKey.set(key, merged);
    removedBooks.push(...ordered.slice(1));
  }

  const resultBooks: T[] = [];
  const emitted = new Set<string>();
  for (const book of books) {
    const key = exactBookIdentityKey(book);
    if (!key) {
      resultBooks.push(book);
    } else if (!emitted.has(key)) {
      const merged = mergedByKey.get(key);
      if (merged) resultBooks.push(merged);
      emitted.add(key);
    }
  }

  return { books: [...resultBooks, ...ungrouped], removedBooks };
}

export interface DuplicateGroup {
  id: string;
  books: BookRecord[];
  reason?: string;
}

/**
 * Tự động tìm và gộp tất cả các sách bị trùng lặp trong toàn bộ kho sách
 */
export function deduplicateBookList(
  books: BookRecord[],
  excludedBookIds: ReadonlySet<string> | string[] = [],
): { cleanBooks: BookRecord[]; mergedCount: number } {
  const result: BookRecord[] = [];
  let mergedCount = 0;
  const excludedIds = excludedBookIds instanceof Set
    ? excludedBookIds
    : new Set(excludedBookIds);

  for (const book of books) {
    if (isDuplicateProtectedBook(book, excludedIds)) {
      result.push({ ...book });
      continue;
    }
    if (!book.title) continue;

    const matchIndex = result.findIndex((existing) => {
      const { isDuplicate } = checkDuplicateBook(
        { title: book.title, author: book.author, publisher: book.publisher },
        [existing],
        0.75
      );
      return isDuplicate;
    });

    if (matchIndex === -1) {
      result.push({ ...book });
    } else {
      mergedCount++;
      const existing = result[matchIndex];
      // Giữ lại bản ghi đầy đủ hơn
      const prefersNew = calculateBookRichness(book) > calculateBookRichness(existing);
      const existingCreated = typeof existing.created_at === 'number' && existing.created_at > 0 ? existing.created_at : 0;
      const incomingCreated = typeof book.created_at === 'number' && book.created_at > 0 ? book.created_at : 0;
      const preservedCreatedAt =
        existingCreated && incomingCreated
          ? Math.min(existingCreated, incomingCreated)
          : existingCreated || incomingCreated;

      const mergedBook: BookRecord = {
        ...existing,
        title: prefersNew ? book.title : existing.title,
        author: (book.author && book.author !== 'Khuyết danh' && book.author !== 'Chưa rõ') ? book.author : existing.author,
        publisher: mergeMetadataText(book.publisher, existing.publisher),
        category: mergeMetadataCategory(book.category, existing.category),
        is_ai_normalized: existing.is_ai_normalized || book.is_ai_normalized,
        cover_url: prefersNew
          ? mergeMetadataText(book.cover_url, existing.cover_url)
          : mergeMetadataText(existing.cover_url, book.cover_url),
        ...(preservedCreatedAt > 0 ? { created_at: preservedCreatedAt } : {}),
        updated_at: Date.now(),
      };
      mergedBook.ai_normalized_fields = getMatchingAiFields(mergedBook, [existing, book]);
      result[matchIndex] = mergedBook;
    }
  }

  return { cleanBooks: result, mergedCount };
}

/**
 * Phân nhóm tất cả các sách trùng lặp để hiển thị cho người dùng lựa chọn cuốn muốn giữ lại (đồng bộ)
 */
export function groupDuplicateBooks(
  books: BookRecord[],
  excludedBookIds: ReadonlySet<string> | string[] = [],
): DuplicateGroup[] {
  const groups: DuplicateGroup[] = [];
  const visited = new Set<string>();
  const total = books.length;
  const excludedIds = excludedBookIds instanceof Set
    ? excludedBookIds
    : new Set(excludedBookIds);

  for (let i = 0; i < total; i++) {
    const book = books[i];
    if (isDuplicateProtectedBook(book, excludedIds)) continue;
    if (visited.has(book.id)) continue;

    const dupBooks: BookRecord[] = [book];
    let groupReason = '';

    for (let j = i + 1; j < total; j++) {
      const other = books[j];
      if (isDuplicateProtectedBook(other, excludedIds)) continue;
      if (visited.has(other.id)) continue;

      const res = isTrueDuplicate(
        { title: book.title, author: book.author, publisher: book.publisher },
        { title: other.title, author: other.author, publisher: other.publisher }
      );

      if (res.isDuplicate) {
        dupBooks.push(other);
        visited.add(other.id);
        if (!groupReason) groupReason = res.reason;
      }
    }

    if (dupBooks.length > 1) {
      visited.add(book.id);
      // Prefer a caller-defined keep rule, then AI normalization, then richness.
      dupBooks.sort((a, b) => {
        if (Boolean(a.is_ai_normalized) !== Boolean(b.is_ai_normalized)) {
          return a.is_ai_normalized ? -1 : 1;
        }
        return calculateBookRichness(b) - calculateBookRichness(a);
      });

      groups.push({
        id: `group_${Date.now()}_${i}_${Math.random().toString(36).substring(2, 5)}`,
        books: dupBooks,
        reason: groupReason,
      });
    }
  }

  return groups;
}

/**
 * Tạo danh sách các khóa chữ ký (signatures) duy nhất cho 1 cặp sách đã xác nhận không trùng lặp
 */
export function getBookPairSignatures(
  bookA: { id?: string; title: string; author?: string },
  bookB: { id?: string; title: string; author?: string }
): string[] {
  const sigs: string[] = [];
  if (bookA.id && bookB.id) {
    const sortedIds = [bookA.id, bookB.id].sort();
    sigs.push(`id:${sortedIds[0]}:::${sortedIds[1]}`);
  }
  const normA = `${normalizeForComparison(bookA.title)}|${normalizeForComparison(bookA.author || '')}`;
  const normB = `${normalizeForComparison(bookB.title)}|${normalizeForComparison(bookB.author || '')}`;
  const sortedNorms = [normA, normB].sort();
  sigs.push(`sig:${sortedNorms[0]}:::${sortedNorms[1]}`);
  return sigs;
}

/**
 * Kiểm tra xem cặp sách này đã từng được người dùng xác nhận là KHÔNG TRÙNG LẶP hay chưa
 */
export function isPairIgnored(
  bookA: { id?: string; title: string; author?: string },
  bookB: { id?: string; title: string; author?: string },
  ignoredSet?: Set<string>
): boolean {
  if (!ignoredSet || ignoredSet.size === 0) return false;
  const sigs = getBookPairSignatures(bookA, bookB);
  return sigs.some((s) => ignoredSet.has(s));
}

interface PreparedAuthorData {
  norm: string;
  isAnon: boolean;
  words: string[];
  sortedWords: string;
}

interface PreparedDuplicateCandidate {
  id: string;
  rawTitle: string;
  rawNormPairSig: string;
  cleanTitle: string;
  volume: string | null;
  isLaterVol: boolean;
  normClean: string;
  words: string[];
  tokenSet: Set<string>;
  noParensNorm: string;
  parenNorm: string;
  seriesPrefixNorm: string;
  seriesSubtitleNorm: string;
  author: PreparedAuthorData;
}

function prepareAuthorData(author?: string): PreparedAuthorData {
  const norm = normalizeForComparison(cleanAuthorName(author));
  const isAnon =
    !norm ||
    norm === 'khuyet danh' ||
    norm === 'chua ro' ||
    norm === 'nhieu tac gia' ||
    norm === 'unknown' ||
    norm === 'dang cap nhat';
  if (isAnon) {
    return { norm, isAnon: true, words: [], sortedWords: '' };
  }
  const words = norm.split(/\s+/).filter(Boolean);
  return {
    norm,
    isAnon: false,
    words,
    sortedWords: [...words].sort().join(' '),
  };
}

function checkPreparedAuthorsCompatible(
  a: PreparedAuthorData,
  b: PreparedAuthorData,
): { compatible: boolean; confidence: number; isKnownDifferent: boolean } {
  if (a.isAnon || b.isAnon) {
    return { compatible: true, confidence: 0.5, isKnownDifferent: false };
  }
  if (a.norm === b.norm) {
    return { compatible: true, confidence: 1.0, isKnownDifferent: false };
  }
  if (a.norm.length >= 3 && b.norm.length >= 3) {
    if (a.norm.startsWith(b.norm) || b.norm.startsWith(a.norm) || a.norm.includes(b.norm) || b.norm.includes(a.norm)) {
      return { compatible: true, confidence: 0.92, isKnownDifferent: false };
    }
  }
  if (a.sortedWords === b.sortedWords) {
    return { compatible: true, confidence: 0.95, isKnownDifferent: false };
  }
  const words1 = a.words;
  const words2 = b.words;
  if (words1.length >= 2 && words2.length >= 2 && words1.length === words2.length) {
    let straightMatch = true;
    for (let i = 0; i < words1.length; i++) {
      const wA = words1[i];
      const wB = words2[i];
      if (wA === wB) continue;
      if ((wA.length === 1 && wB.startsWith(wA)) || (wB.length === 1 && wA.startsWith(wB))) continue;
      straightMatch = false;
      break;
    }
    if (straightMatch) {
      return { compatible: true, confidence: 0.90, isKnownDifferent: false };
    }

    const unusedB = [...words2];
    let permutedMatch = true;
    for (const wordA of words1) {
      const idx = unusedB.findIndex((wordB) =>
        wordA === wordB ||
        (wordA.length === 1 && wordB.startsWith(wordA)) ||
        (wordB.length === 1 && wordA.startsWith(wordB)),
      );
      if (idx === -1) {
        permutedMatch = false;
        break;
      }
      unusedB.splice(idx, 1);
    }
    if (permutedMatch && unusedB.length === 0) {
      return { compatible: true, confidence: 0.90, isKnownDifferent: false };
    }
  }

  if (words1.length === 1 || words2.length === 1) {
    const singleWord = words1.length === 1 ? words1[0] : words2[0];
    const multiWords = words1.length === 1 ? words2 : words1;
    if (singleWord.length >= 3 && multiWords.includes(singleWord)) {
      return { compatible: true, confidence: 0.85, isKnownDifferent: false };
    }
  }

  const maxLen = Math.max(a.norm.length, b.norm.length);
  const minLen = Math.min(a.norm.length, b.norm.length);
  if (maxLen > 0 && minLen / maxLen < 0.70) {
    return { compatible: false, confidence: minLen / maxLen, isKnownDifferent: true };
  }
  const sim = rawNormalizedSimilarity(a.norm, b.norm);
  if (sim >= 0.70) {
    return { compatible: true, confidence: sim, isKnownDifferent: false };
  }
  return { compatible: false, confidence: sim, isKnownDifferent: true };
}

function checkPreparedDuplicate(
  a: PreparedDuplicateCandidate,
  b: PreparedDuplicateCandidate,
): { isDuplicate: boolean; score: number; reason: string } {
  if (!a.rawTitle || !b.rawTitle) {
    return { isDuplicate: false, score: 0, reason: 'Thiếu tên sách' };
  }

  if (a.volume && b.volume && a.volume !== b.volume) {
    return { isDuplicate: false, score: 0, reason: `Khác tập: Tập ${a.volume} vs Tập ${b.volume}` };
  }
  if ((a.isLaterVol && !b.volume) || (b.isLaterVol && !a.volume)) {
    return { isDuplicate: false, score: 0, reason: 'Một cuốn là phần tiếp theo' };
  }

  const authorCheck = checkPreparedAuthorsCompatible(a.author, b.author);
  if (authorCheck.isKnownDifferent) {
    return { isDuplicate: false, score: 0, reason: 'Khác tác giả' };
  }

  const normCleanA = a.normClean;
  const normCleanB = b.normClean;

  if (a.seriesPrefixNorm && b.seriesPrefixNorm) {
    const pMax = Math.max(a.seriesPrefixNorm.length, b.seriesPrefixNorm.length);
    const pMin = Math.min(a.seriesPrefixNorm.length, b.seriesPrefixNorm.length);
    if (pMax > 0 && pMin / pMax >= 0.85) {
      const prefixSim = rawNormalizedSimilarity(a.seriesPrefixNorm, b.seriesPrefixNorm);
      if (prefixSim >= 0.85 && a.seriesSubtitleNorm && b.seriesSubtitleNorm) {
        const sMax = Math.max(a.seriesSubtitleNorm.length, b.seriesSubtitleNorm.length);
        const sMin = Math.min(a.seriesSubtitleNorm.length, b.seriesSubtitleNorm.length);
        const subSim = sMax > 0 && sMin / sMax < 0.6
          ? sMin / sMax
          : rawNormalizedSimilarity(a.seriesSubtitleNorm, b.seriesSubtitleNorm);
        if (subSim < 0.6) {
          return { isDuplicate: false, score: 0, reason: 'Cùng bộ nhưng khác tựa con' };
        }
      }
    }
  }

  const wordsA = a.words;
  const wordsB = b.words;
  let commonPrefixWords = 0;
  while (
    commonPrefixWords < wordsA.length &&
    commonPrefixWords < wordsB.length &&
    wordsA[commonPrefixWords] === wordsB[commonPrefixWords]
  ) {
    commonPrefixWords++;
  }

  if (commonPrefixWords >= 2) {
    const restA = wordsA.slice(commonPrefixWords).join(' ');
    const restB = wordsB.slice(commonPrefixWords).join(' ');
    if (restA.length >= 4 && restB.length >= 4) {
      const rMax = Math.max(restA.length, restB.length);
      const rMin = Math.min(restA.length, restB.length);
      const restSim = rMax > 0 && rMin / rMax < 0.5
        ? rMin / rMax
        : rawNormalizedSimilarity(restA, restB);
      if (restSim < 0.5) {
        return { isDuplicate: false, score: 0, reason: 'Cùng tựa đề tiền tố nhưng nội dung sau khác biệt' };
      }
    }
  }

  if (normCleanA !== normCleanB) {
    const isSubstring = normCleanA.includes(normCleanB) || normCleanB.includes(normCleanA);
    if (isSubstring) {
      const aIsShort = normCleanA.length < normCleanB.length;
      const shortStr = aIsShort ? normCleanA : normCleanB;
      const longStr = aIsShort ? normCleanB : normCleanA;
      const shortRaw = aIsShort ? a.rawTitle.trim() : b.rawTitle.trim();
      const longRaw = aIsShort ? b.rawTitle.trim() : a.rawTitle.trim();
      const shortTokensCount = aIsShort ? wordsA.length : wordsB.length;

      if (shortStr.length >= 8 && shortTokensCount >= 2 && authorCheck.compatible) {
        if (longStr.startsWith(shortStr)) {
          const remainder = longStr.slice(shortStr.length).trim();
          const hasSeparator = /[-–—:/(]/.test(longRaw.slice(shortRaw.length)) || /^[–—\-:/(]/.test(remainder);
          const stopWords = new Set(['tap', 'quyen', 'phan', 'cuon', 'vol', 'nxb', 'ban', 'sach', 'nam', 'in', 'dich', 'tai', 'truyen', 'tieu', 'thuyet']);
          const diffWords = remainder.split(/\s+/).filter((w) => !stopWords.has(w) && w.length >= 2);
          if (hasSeparator || diffWords.length === 0) {
            return {
              isDuplicate: true,
              score: 92,
              reason: 'Một bản ghi chứa tựa đề gốc có thêm phụ đề hoặc thông tin ấn bản phía sau',
            };
          }
        }

        if (longStr.endsWith(shortStr)) {
          const prefixPart = longStr.slice(0, longStr.length - shortStr.length).trim();
          const rawPrefixPart = longRaw.slice(0, longRaw.length - shortRaw.length);
          const hasSeparator = /[-–—:/(]/.test(rawPrefixPart) || /[-–—:/(]$/.test(prefixPart);
          const isNumericOrShortPrefix = /^\d+$/.test(prefixPart) || prefixPart.length <= 10;
          if (hasSeparator || isNumericOrShortPrefix) {
            return {
              isDuplicate: true,
              score: 92,
              reason: 'Một bản ghi chứa tựa đề gốc có thêm mã số/năm/tiền tố phía trước',
            };
          }
        }
      }
    }
  }

  if (normCleanA === normCleanB && normCleanA.length > 0) {
    return { isDuplicate: true, score: 100, reason: 'Tên sách hoàn toàn trùng khớp' };
  }

  if (a.noParensNorm && b.noParensNorm && a.noParensNorm === b.noParensNorm && a.noParensNorm.length >= 4) {
    return { isDuplicate: true, score: 98, reason: 'Trùng tên chính (khác biệt phụ đề trong ngoặc)' };
  }

  if (a.parenNorm && a.parenNorm === normCleanB && normCleanB.length >= 4) {
    return { isDuplicate: true, score: 95, reason: 'Trùng tên tiếng nước ngoài trong ngoặc' };
  }
  if (b.parenNorm && b.parenNorm === normCleanA && normCleanA.length >= 4) {
    return { isDuplicate: true, score: 95, reason: 'Trùng tên tiếng nước ngoài trong ngoặc' };
  }

  if (wordsA.length === wordsB.length && wordsA.length >= 2) {
    let diffWordCount = 0;
    let diffWordA = '';
    let diffWordB = '';

    for (let i = 0; i < wordsA.length; i++) {
      const wA = wordsA[i];
      const wB = wordsB[i];
      if (wA !== wB) {
        const lenDiff = Math.abs(wA.length - wB.length);
        const isMinorTypo =
          (lenDiff <= 1 && levenshteinDistance(wA, wB) <= 1) ||
          (wA.length >= 5 && wB.length >= 5 && lenDiff <= 2 && levenshteinDistance(wA, wB) <= 2);
        if (isMinorTypo) {
          diffWordCount++;
          diffWordA = wA;
          diffWordB = wB;
        } else {
          diffWordCount += 2;
        }
        if (diffWordCount > 1) break;
      }
    }

    if (diffWordCount === 1 && authorCheck.compatible && authorCheck.confidence >= 0.7) {
      return {
        isDuplicate: true,
        score: 92,
        reason: `Trùng tên sách (sai khác nhẹ 1 ký tự: "${diffWordA}" vs "${diffWordB}")`,
      };
    }
  }

  if (
    authorCheck.compatible &&
    authorCheck.confidence >= 0.7 &&
    Math.abs(wordsA.length - wordsB.length) === 1
  ) {
    const shortTokens = wordsA.length < wordsB.length ? wordsA : wordsB;
    const longTokens = wordsA.length < wordsB.length ? wordsB : wordsA;
    if (shortTokens.length >= 3) {
      let diffIdx = -1;
      let sIdx = 0;
      for (let lIdx = 0; lIdx < longTokens.length; lIdx++) {
        if (sIdx < shortTokens.length && longTokens[lIdx] === shortTokens[sIdx]) {
          sIdx++;
        } else if (diffIdx === -1) {
          diffIdx = lIdx;
        } else {
          diffIdx = -2;
          break;
        }
      }

      if (sIdx === shortTokens.length && diffIdx !== -2) {
        const extraWord = longTokens[diffIdx >= 0 ? diffIdx : longTokens.length - 1];
        const isVolOrNumber = /^\d+$/.test(extraWord) || ['tap', 'phan', 'vol', 'quyen', 'thuong', 'ha', 'trung', 'cuon', 'i', 'ii', 'iii', 'iv', 'v'].includes(extraWord);
        if (!isVolOrNumber) {
          return {
            isDuplicate: true,
            score: 88,
            reason: `Cùng tác giả, tên sách chỉ thêm 1 từ bổ trợ ("${extraWord}")`,
          };
        }
      }
    }
  }

  if (authorCheck.compatible && normCleanA.length >= 4 && normCleanB.length >= 4) {
    const maxLen = Math.max(normCleanA.length, normCleanB.length);
    const minLen = Math.min(normCleanA.length, normCleanB.length);
    const lenRatio = maxLen > 0 ? minLen / maxLen : 0;
    if (lenRatio < 0.70) {
      return { isDuplicate: false, score: 0, reason: 'Hai cuốn sách khác nhau' };
    }

    let intersectionCount = 0;
    for (const t of a.tokenSet) {
      if (b.tokenSet.has(t)) intersectionCount++;
    }
    const unionCount = a.tokenSet.size + b.tokenSet.size - intersectionCount;
    const jaccard = unionCount > 0 ? intersectionCount / unionCount : 0;

    if (jaccard < 0.75 && lenRatio < 0.82) {
      return { isDuplicate: false, score: 0, reason: 'Hai cuốn sách khác nhau' };
    }

    const overallSim = rawNormalizedSimilarity(normCleanA, normCleanB);
    if (overallSim >= 0.82 || (jaccard >= 0.75 && overallSim >= 0.70)) {
      const matchScore = Math.round(Math.max(overallSim, jaccard) * 100);
      return {
        isDuplicate: true,
        score: matchScore,
        reason: `Độ tương đồng cao (${matchScore}%) giữa "${a.cleanTitle}" và "${b.cleanTitle}"`,
      };
    }
  }

  return { isDuplicate: false, score: 0, reason: 'Hai cuốn sách khác nhau' };
}

/**
 * Phân nhóm tất cả các sách trùng lặp bất đồng bộ có báo cáo tiến độ % (Non-blocking Progressive Scanner)
 * Nhường quyền xử lý cho UI Event Loop theo khung thời gian thực (~35ms) để giao diện mượt mà không bị nghẽn sleep.
 */
export async function groupDuplicateBooksAsync(
  books: BookRecord[],
  onProgress?: (percent: number, current: number, total: number) => void,
  ignoredPairSignatures?: Set<string> | string[],
  compareKeepPreference?: (left: BookRecord, right: BookRecord) => number,
  excludedBookIds: ReadonlySet<string> | string[] = [],
  options?: {
    normalizeBook?: (book: BookRecord) => BookRecord;
    shouldMarkDistinct?: (left: BookRecord, right: BookRecord) => boolean;
  },
): Promise<DuplicateGroup[]> {
  const groups: DuplicateGroup[] = [];
  const visited = new Set<string>();
  const excludedIds = excludedBookIds instanceof Set
    ? excludedBookIds
    : new Set(excludedBookIds);
  const candidates = books.filter((book) => !isDuplicateProtectedBook(book, excludedIds));
  const total = candidates.length;
  if (total === 0) {
    if (onProgress) onProgress(100, 0, 0);
    return groups;
  }

  const ignoredSet = ignoredPairSignatures
    ? ignoredPairSignatures instanceof Set
      ? ignoredPairSignatures
      : new Set(ignoredPairSignatures)
    : new Set<string>();
  const hasIgnoredSet = ignoredSet.size > 0;

  const candidatesByKey = new Map<string, number[]>();
  const addKeyIndex = (key: string, idx: number) => {
    let list = candidatesByKey.get(key);
    if (!list) {
      list = [];
      candidatesByKey.set(key, list);
    }
    list.push(idx);
  };

  const preparedCandidates: PreparedDuplicateCandidate[] = new Array(total);
  const candidateTokenLists: string[][] = new Array(total);

  for (let index = 0; index < total; index++) {
    const book = candidates[index];
    const normBook = options?.normalizeBook ? options.normalizeBook(book) : book;
    const rawTitle = normBook.title || '';
    const meta = extractBookMetadata(rawTitle);
    const normClean = normalizeForComparison(meta.cleanTitle);
    const words = normClean ? normClean.split(/\s+/).filter(Boolean) : [];
    const tokenSet = new Set(words);
    const parenMatch = meta.cleanTitle.match(/\((.*?)\)/)?.[1] || '';
    const noParensNorm = normalizeForComparison(meta.cleanTitle.replace(/\(.*?\)/g, '').replace(/\[.*?\]/g, ''));
    const parenNorm = parenMatch ? normalizeForComparison(parenMatch) : '';

    preparedCandidates[index] = {
      id: book.id,
      rawTitle,
      rawNormPairSig: hasIgnoredSet
        ? `${normalizeForComparison(book.title)}|${normalizeForComparison(book.author || '')}`
        : '',
      cleanTitle: meta.cleanTitle,
      volume: meta.volume,
      isLaterVol: meta.volume !== null && meta.volume !== '1' && meta.volume !== 'thuong',
      normClean,
      words,
      tokenSet,
      noParensNorm,
      parenNorm,
      seriesPrefixNorm: meta.seriesPrefix ? normalizeForComparison(meta.seriesPrefix) : '',
      seriesSubtitleNorm: meta.seriesSubtitle ? normalizeForComparison(meta.seriesSubtitle) : '',
      author: prepareAuthorData(normBook.author),
    };

    const indexedTokens: string[] = [];
    for (const token of tokenSet) {
      if (token.length >= 2) {
        indexedTokens.push(token);
        addKeyIndex(`tok:${token}`, index);
      }
    }
    if (indexedTokens.length === 0) {
      for (const token of tokenSet) {
        indexedTokens.push(token);
        addKeyIndex(`tok:${token}`, index);
      }
    }
    candidateTokenLists[index] = indexedTokens;

    if (normClean) {
      addKeyIndex(`title:${normClean}`, index);
    }
    if (noParensNorm && noParensNorm !== normClean) {
      addKeyIndex(`noparens:${noParensNorm}`, index);
    }
    if (parenNorm) {
      addKeyIndex(`paren:${parenNorm}`, index);
    }
  }

  // Xử lý từ tựa đề ngắn đến dài để tập token nhỏ luôn đi trước tập token lớn (đảm bảo nguyên lý chuồng bồ câu)
  const processingOrder = new Array<number>(total);
  for (let i = 0; i < total; i++) processingOrder[i] = i;
  processingOrder.sort((a, b) => {
    const wordDiff = preparedCandidates[a].words.length - preparedCandidates[b].words.length;
    if (wordDiff !== 0) return wordDiff;
    return preparedCandidates[a].normClean.length - preparedCandidates[b].normClean.length;
  });
  const rankByIndex = new Int32Array(total);
  for (let rank = 0; rank < total; rank++) {
    rankByIndex[processingOrder[rank]] = rank;
  }

  let lastYieldAt = Date.now();
  if (onProgress) {
    onProgress(0, 0, total);
  }

  const collectBucketAfterRank = (key: string, minRank: number, target: Set<number>) => {
    const bucket = candidatesByKey.get(key);
    if (!bucket) return;
    for (let k = 0; k < bucket.length; k++) {
      const idx = bucket[k];
      if (rankByIndex[idx] > minRank) {
        target.add(idx);
      }
    }
  };

  for (let rank = 0; rank < total; rank++) {
    if (rank > 0 && ((rank & 63) === 0 || rank === total - 1)) {
      const now = Date.now();
      if (now - lastYieldAt >= 35) {
        const percent = Math.min(100, Math.round(((rank + 1) / total) * 100));
        if (onProgress) {
          onProgress(percent, rank + 1, total);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        lastYieldAt = Date.now();
      }
    }

    const i = processingOrder[rank];
    const book = candidates[i];
    if (visited.has(book.id)) continue;

    const prepA = preparedCandidates[i];
    const dupBooks: BookRecord[] = [book];
    let groupReason = '';

    const candidateIndexes = new Set<number>();
    if (prepA.normClean) {
      collectBucketAfterRank(`title:${prepA.normClean}`, rank, candidateIndexes);
      collectBucketAfterRank(`noparens:${prepA.normClean}`, rank, candidateIndexes);
      collectBucketAfterRank(`paren:${prepA.normClean}`, rank, candidateIndexes);
    }
    if (prepA.noParensNorm) {
      collectBucketAfterRank(`noparens:${prepA.noParensNorm}`, rank, candidateIndexes);
      collectBucketAfterRank(`title:${prepA.noParensNorm}`, rank, candidateIndexes);
    }
    if (prepA.parenNorm) {
      collectBucketAfterRank(`title:${prepA.parenNorm}`, rank, candidateIndexes);
    }

    const tokensA = candidateTokenLists[i];
    if (tokensA.length > 0) {
      const minRequiredProbes = tokensA.length === 1
        ? 1
        : Math.min(tokensA.length, Math.max(2, Math.floor(tokensA.length / 7) + 1));

      if (tokensA.length <= minRequiredProbes) {
        for (let t = 0; t < tokensA.length; t++) {
          collectBucketAfterRank(`tok:${tokensA[t]}`, rank, candidateIndexes);
        }
      } else {
        const rankedTokens = tokensA
          .map((token) => ({
            token,
            size: candidatesByKey.get(`tok:${token}`)?.length || 0,
          }))
          .sort((a, b) => a.size - b.size);
        for (let t = 0; t < minRequiredProbes; t++) {
          collectBucketAfterRank(`tok:${rankedTokens[t].token}`, rank, candidateIndexes);
        }
        // Dò thêm tối đa 1 token thứ 3 nếu bucket nhỏ (<= 120) để bắt thêm trường hợp 2 từ lỗi chính tả nhẹ
        if (
          minRequiredProbes < tokensA.length &&
          rankedTokens[minRequiredProbes] &&
          rankedTokens[minRequiredProbes].size <= 120
        ) {
          collectBucketAfterRank(`tok:${rankedTokens[minRequiredProbes].token}`, rank, candidateIndexes);
        }
      }
    }

    for (const j of candidateIndexes) {
      const other = candidates[j];
      if (visited.has(other.id)) continue;

      const prepB = preparedCandidates[j];
      if (hasIgnoredSet) {
        const idKey = prepA.id <= prepB.id ? `id:${prepA.id}:::${prepB.id}` : `id:${prepB.id}:::${prepA.id}`;
        if (ignoredSet.has(idKey)) continue;
        const sigKey =
          prepA.rawNormPairSig <= prepB.rawNormPairSig
            ? `sig:${prepA.rawNormPairSig}:::${prepB.rawNormPairSig}`
            : `sig:${prepB.rawNormPairSig}:::${prepA.rawNormPairSig}`;
        if (ignoredSet.has(sigKey)) continue;
      }

      if (options?.shouldMarkDistinct?.(book, other)) continue;

      const res = checkPreparedDuplicate(prepA, prepB);
      if (res.isDuplicate) {
        dupBooks.push(other);
        visited.add(other.id);
        if (!groupReason) groupReason = res.reason;
      }
    }

    if (dupBooks.length > 1) {
      visited.add(book.id);
      dupBooks.sort((a, b) => {
        const preferred = compareKeepPreference?.(a, b) || 0;
        if (preferred) return preferred;
        if (Boolean(a.is_ai_normalized) !== Boolean(b.is_ai_normalized)) {
          return a.is_ai_normalized ? -1 : 1;
        }
        return calculateBookRichness(b) - calculateBookRichness(a);
      });

      groups.push({
        id: `group_${Date.now()}_${i}_${Math.random().toString(36).substring(2, 5)}`,
        books: dupBooks,
        reason: groupReason,
      });
    }
  }

  if (onProgress) {
    onProgress(100, total, total);
  }

  return groups;
}

/**
 * Kiểm tra xem một đề xuất thay đổi Tiêu đề / Tác giả có phải là thay đổi ngữ nghĩa lớn
 * cần người dùng duyệt hay chỉ là chuẩn hóa định dạng / sửa chính tả / viết hoa / dấu ngăn cách.
 * 
 * Trả về:
 * - false (Không cần duyệt, tự động áp dụng): Trình bày lại chữ hoa/thường, chuẩn hóa dấu gạch ngang '-', dấu phẩy ',',
 *   sửa lỗi chính tả nhẹ / dấu tiếng Việt (tương đồng >= 82%), điền tác giả khi bản gốc là khuyết danh/trống.
 * - true (Cần duyệt): Tên sách bị đổi thành một tác phẩm hoàn toàn khác, tác giả bị thay thế bởi người khác.
 */
export function isMeaningfulChange(
  origText: string,
  proposedText: string,
  isAuthor = false
): boolean {
  const origTrim = (origText || '').trim();
  const propTrim = (proposedText || '').trim();

  // Nếu cả 2 đều rỗng hoặc giống hệt nhau
  if (!propTrim || origTrim === propTrim) return false;

  // Nếu bản gốc rỗng hoặc mang tính placeholder ("Chưa rõ", "Khuyết danh", "Nhiều tác giả")
  if (!origTrim) return false;
  const origLower = origTrim.toLowerCase();
  if (
    isAuthor &&
    (origLower === 'khuyết danh' ||
      origLower === 'nhiều tác giả' ||
      origLower === 'chưa rõ' ||
      origLower === 'unknown' ||
      origLower === 'đang cập nhật')
  ) {
    return false;
  }

  // 1. So sánh sau khi loại bỏ dấu cách và ký tự đặc biệt / phân cách (-, _, –, —, ,, ;, :, /, ...)
  const cleanOrig = origLower.replace(/[\s\-_–—,;:\/\.\(\)\[\]"']/gu, '');
  const cleanProp = propTrim.toLowerCase().replace(/[\s\-_–—,;:\/\.\(\)\[\]"']/gu, '');
  if (cleanOrig === cleanProp) {
    // Chỉ khác biệt về viết hoa thường, dấu cách hoặc dấu phân cách (ví dụ "Bảo Ninh - Nguyễn Quang Lập" -> "Bảo Ninh, Nguyễn Quang Lập")
    return false;
  }

  // 2. So sánh từ không dấu (bỏ qua dấu tiếng Việt & dấu phân cách)
  const noDauOrig = normalizeForComparison(origTrim);
  const noDauProp = normalizeForComparison(propTrim);
  if (noDauOrig === noDauProp) {
    // Cùng nội dung từ gốc, chỉ khác dấu tiếng Việt / hoa thường / định dạng
    return false;
  }

  // 3. Với Tác giả: Tách danh sách tác giả theo các dấu phân cách (-, ,, ;, /, và, &)
  if (isAuthor) {
    const splitTokens = (str: string) =>
      str
        .split(/[\-,;\/\&]|(\bvà\b)/i)
        .map((t) => (t ? normalizeForComparison(t) : ''))
        .filter(Boolean)
        .sort();
    const tokensOrig = splitTokens(origTrim);
    const tokensProp = splitTokens(propTrim);
    if (tokensOrig.join('|') === tokensProp.join('|')) {
      return false;
    }
  }

  // 4. Tính độ tương đồng chuỗi: nếu tương đồng >= 82% (sửa lỗi chính tả nhẹ, ví dụ "đã quý" -> "đá quý")
  const similarity = stringSimilarity(origTrim, propTrim);
  if (similarity >= 0.82) {
    return false;
  }

  // Nếu khác biệt lớn (< 82% tương đồng hoặc đổi tên tác phẩm/tác giả hoàn toàn) -> Bắt buộc duyệt
  return true;
}
