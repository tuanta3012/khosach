/**
 * Hàm phân tích ngày tháng tiếng Việt chuẩn (Ví dụ: "22:01:36 29/9/2026" hoặc "22:01:36.123 29/9/2026")
 */
export function parseVietnameseDate(dateStr: string): number {
  if (!dateStr) return Date.now();
  const trimmed = dateStr.trim();
  if (/^\d{10,15}$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!isNaN(num) && num > 0) return num;
  }
  try {
    const parts = trimmed.split(' ');
    if (parts.length === 2) {
      const timePart = parts[0]; // "22:01:36" hoặc "22:01:36.123"
      const datePart = parts[1]; // "29/9/2026"
      const timeSubparts = timePart.split(':');
      const dateSubparts = datePart.split('/');
      if (timeSubparts.length >= 2 && dateSubparts.length === 3) {
        const hours = parseInt(timeSubparts[0], 10);
        const minutes = parseInt(timeSubparts[1], 10);
        const secParts = (timeSubparts[2] || '0').split('.');
        const seconds = parseInt(secParts[0] || '0', 10);
        const ms = secParts[1] ? parseInt(secParts[1].padEnd(3, '0').slice(0, 3), 10) : 0;
        const day = parseInt(dateSubparts[0], 10);
        const month = parseInt(dateSubparts[1], 10) - 1; // 0-indexed month
        const year = parseInt(dateSubparts[2], 10);
        const ts = new Date(year, month, day, hours, minutes, seconds, ms).getTime();
        if (!isNaN(ts)) return ts;
      }
    }
    const parsed = Date.parse(trimmed);
    if (!isNaN(parsed)) return parsed;
  } catch {}
  return Date.now();
}

/**
 * Định dạng Timestamp thành ngày tiếng Việt đẹp (Ví dụ: "22:01:36 29/9/2026")
 */
export function formatVietnameseDate(timestamp: number): string {
  try {
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return '';
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    const seconds = String(d.getSeconds()).padStart(2, '0');
    const day = d.getDate();
    const month = d.getMonth() + 1;
    const year = d.getFullYear();
    return `${hours}:${minutes}:${seconds} ${day}/${month}/${year}`;
  } catch {
    return '';
  }
}

/**
 * Định dạng Timestamp kèm mili-giây cho cột Ngày Tạo để giữ nguyên thứ tự chính xác khi thêm nhiều sách liên tiếp
 */
export function formatVietnameseDateWithMs(timestamp: number): string {
  try {
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return '';
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    const seconds = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    const day = d.getDate();
    const month = d.getMonth() + 1;
    const year = d.getFullYear();
    return `${hours}:${minutes}:${seconds}.${ms} ${day}/${month}/${year}`;
  } catch {
    return '';
  }
}

/**
 * Định dạng Timestamp thành ngày tiếng Việt đầy đủ kèm Múi giờ GMT+7
 * Ví dụ: "22:39:53 04/10/2026 (GMT+7)"
 */
export function formatVietnameseFullDate(input?: number | string | Date): string {
  try {
    const d = input ? new Date(input) : new Date();
    if (isNaN(d.getTime())) return '';
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    const seconds = String(d.getSeconds()).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    return `${hours}:${minutes}:${seconds} ${day}/${month}/${year} (GMT+7)`;
  } catch {
    return '';
  }
}
