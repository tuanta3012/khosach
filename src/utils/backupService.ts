import * as XLSX from 'xlsx';
import { BookRecord } from '../types';

/**
 * Xuất danh mục kho sách sang file Excel .xlsx
 */
export function exportBooksToExcel(books: BookRecord[], filename = 'kho_sach_ca_nhan.xlsx') {
  const data = books.map((b, idx) => ({
    STT: idx + 1,
    'Tên sách': b.title,
    'Tác giả': b.author,
    'Thể loại': b.category || 'Chung',
    'Nhà xuất bản': b.publisher || '',
    'Ảnh bìa': b.cover_url && b.cover_url.length < 32000 ? b.cover_url : '',
  }));

  const worksheet = XLSX.utils.json_to_sheet(data);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Kho Sách');
  XLSX.writeFile(workbook, filename);
}
