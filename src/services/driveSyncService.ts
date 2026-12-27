import { BookRecord, NORMALIZE_FIELD_KEYS, NormalizeFieldKey, UserRole } from '../types';
import { sanitizeDocId, sanitizeSingleCategory, smartDriveFetch } from '../utils/driveSyncClient';
import { getAccessToken } from './googleAuthService';

// Toàn bộ lệnh gọi Google API trong module này được định tuyến tự động qua smartDriveFetch:
// 1. Interceptor tự động bắt mã 401 -> Silent Refresh token ngầm -> Tự động Retry ngay lập tức
// 2. Bypass CORS và tối ưu kết nối HTTP trên Android qua CapacitorHttp
const fetch = smartDriveFetch;

import { saveStoredGeminiApiKeys, saveStoredSharedGeminiApiKeys } from './geminiService';
import {
  loadZLibraryConfig,
  normalizeSharedZLibraryConfig,
  saveZLibraryConfig,
  toSharedZLibraryConfig,
  type SharedZLibraryConfig,
} from './zlibraryService';
import { CURRENT_APP_VERSION } from '../version';
import {
  getPendingBookMutations,
  removePendingBookMutationsByIds,
  clearPendingBookMutations,
  isMasterRestoreRequired,
  setMasterRestoreRequired,
  getLastDriveSyncTimestamp,
  setLastDriveSyncTimestamp,
  parseCreatedTimestampFromBookId,
} from '../utils/localBooksStorage';
import { log } from '../utils/logger';
import {
  removeAssignedFilesForWorkspace,
  removeAssignedFileForMember,
  consumeAssignedFileForMember,
  ensureAssignedFilesPublishedForMembers,
} from './firebaseShareRelayService';
import { findClosestExistingCategory, insertCategoryIntoList } from '../utils/categoryMatcher';
import {
  arePaperBookListsEquivalent,
  isExplicitDeletionOfRemoteBooks,
  shouldRejectEmptyDriveSnapshot,
} from '../utils/driveSyncSafety';
import { recordNetworkActivity } from './networkService';
import {
  formatVietnameseDate,
  formatVietnameseDateWithMs,
  formatVietnameseFullDate,
  parseVietnameseDate,
} from './vietnameseDateService';

export { formatVietnameseFullDate };

export interface FamilyMember {
  email: string;
  role: 'Owner' | 'Editor' | 'Viewer';
  addedAt: string;
  permissionId?: string;
  apiKey?: string;
  apiKeys?: string[];
  apiKeyUpdatedAt?: string;
  shareKeys?: boolean;
}

export interface SpreadsheetInfo {
  id: string;
  name: string;
  webViewLink?: string;
  isNew?: boolean;
}

export interface DuplicateResolutionLog {
  id: string;
  originalTitle: string;
  matchedTitle?: string;
  action: 'MERGED' | 'IGNORED' | 'FIXED' | 'DELETED';
  resolvedAt: string;
  resolvedBy?: string;
  note?: string;
}

export interface SheetConfigMetadata {
  schemaVersion?: number;
  status: 'active' | 'unlinked';
  lastAction?: 'create' | 'link' | 'switch' | 'unlink' | 'sync' | 'update';
  activeFileId?: string;
  activeFileName?: string;
  activeFileUrl?: string;
  adminEmail: string;
  linkedAccountEmail?: string;
  linkedTimestamp?: string;
  linkedLocalTimeVi?: string;
  updatedAt: string;
  updatedAtVi?: string;
  appName?: string;
  appVersion?: string;
  lastSyncBy?: string;
  ignoredDuplicatePairs?: string[];
  resolvedDuplicates?: DuplicateResolutionLog[];
  userApiKeys?: Record<string, string[]>;
  zlibraryConfig?: SharedZLibraryConfig;
  customSettings?: Record<string, any>;
}

export interface MasterSyncState {
  schemaVersion?: number;
  status: 'active' | 'unlinked';
  lastAction: 'create' | 'link' | 'switch' | 'unlink' | 'update';
  activeFileId: string;
  activeFileName: string;
  activeFileUrl: string;
  adminEmail: string;
  linkedAccountEmail?: string;
  linkedTimestamp?: string;
  linkedLocalTimeVi?: string;
  updatedAt: string;
  updatedAtVi?: string;
  members: FamilyMember[];
  ignoredDuplicatePairs?: string[];
  userApiKeys?: Record<string, string[]>;
  zlibraryConfig?: SharedZLibraryConfig;
  customSettings?: Record<string, any>;
}

export const KHOSACH_SHEET_TITLE = 'Khosach';
export const MASTER_CONFIG_SHEET_TITLE = '__CONFIG__';
export const CONFIG_SHEET_TITLE = '__CONFIG__';
const KNOWN_SPREADSHEETS_STORAGE_KEY = 'library_known_spreadsheets_v2';
export const APP_PROPERTY_KEY = 'app';
export const APP_PROPERTY_VALUE = 'khosach_app';

export const DRIVE_APP_TAG = {
  key: 'khosach_app_id',
  value: 'com.khosach.app',
  appKey: 'app_id',
  appValue: 'com.khosach.app',
  legacyKey: 'app',
  legacyValue: 'khosach_app',
};

/**
 * Đọc danh sách các file Google Sheet do App tạo đã lưu trong bộ nhớ máy
 */
export function getKnownSpreadsheets(): SpreadsheetInfo[] {
  try {
    const raw = localStorage.getItem(KNOWN_SPREADSHEETS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

/**
 * Lưu một file Google Sheet do App tạo vào danh bạ file của ứng dụng
 */
export function saveKnownSpreadsheet(sheet: SpreadsheetInfo): void {
  if (!sheet || !sheet.id) return;
  try {
    const current = getKnownSpreadsheets();
    const map = new Map<string, SpreadsheetInfo>();
    current.forEach((s) => map.set(s.id, s));
    map.set(sheet.id, {
      id: sheet.id,
      name: sheet.name || 'Kho Sách',
      webViewLink: sheet.webViewLink || `https://docs.google.com/spreadsheets/d/${sheet.id}/edit`,
    });
    const updated = Array.from(map.values());
    localStorage.setItem(KNOWN_SPREADSHEETS_STORAGE_KEY, JSON.stringify(updated));
  } catch {}
}

/**
 * Xóa một file khỏi danh bạ file
 */
export function removeKnownSpreadsheet(sheetId: string): void {
  if (!sheetId) return;
  try {
    const current = getKnownSpreadsheets();
    const filtered = current.filter((s) => s.id !== sheetId);
    localStorage.setItem(KNOWN_SPREADSHEETS_STORAGE_KEY, JSON.stringify(filtered));
  } catch {}
}

const readStateCache = new Map<string, { timestamp: number; data: { metadata: SheetConfigMetadata; members: FamilyMember[] } | null }>();
const driveStatusCache = new Map<string, { timestamp: number; data: { exists: boolean; trashed: boolean; name?: string; ownerEmail?: string; error?: string } }>();
const readStateInFlight = new Map<string, Promise<{ metadata: SheetConfigMetadata; members: FamilyMember[] } | null>>();
const driveStatusInFlight = new Map<string, Promise<{ exists: boolean; trashed: boolean; name?: string; ownerEmail?: string; error?: string }>>();
const CACHE_TTL_MS = 120000; // 120 seconds cache to prevent rate limit quota exceeded

export function clearSyncCaches(spreadsheetId?: string) {
  if (spreadsheetId) {
    readStateCache.delete(spreadsheetId);
    driveStatusCache.delete(spreadsheetId);
    readStateInFlight.delete(spreadsheetId);
    driveStatusInFlight.delete(spreadsheetId);
  } else {
    readStateCache.clear();
    driveStatusCache.clear();
    readStateInFlight.clear();
    driveStatusInFlight.clear();
  }
}

/**
 * Kiểm tra xem tệp Google Sheet còn tồn tại trên Google Drive và không bị xóa vào Thùng rác (trash)
 */
export async function checkSpreadsheetStatusOnDrive(
  accessToken: string,
  spreadsheetId: string
): Promise<{ exists: boolean; trashed: boolean; name?: string; ownerEmail?: string; error?: string }> {
  if (!accessToken || !spreadsheetId) {
    return { exists: false, trashed: false, error: 'MISSING_PARAMS' };
  }

  const cached = driveStatusCache.get(spreadsheetId);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  const existingInFlight = driveStatusInFlight.get(spreadsheetId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const run = (async (): Promise<{ exists: boolean; trashed: boolean; name?: string; ownerEmail?: string; error?: string }> => {
    try {
      let driveOwnerEmail: string | undefined = undefined;
      let driveError: string | undefined = undefined;

      // 1. Kiểm tra qua Drive API trước (lấy cả owner thực tế và tên file)
      try {
        const url = `https://www.googleapis.com/drive/v3/files/${spreadsheetId}?fields=id,name,trashed,owners(emailAddress),appProperties&supportsAllDrives=true`;
        const resp = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });

        if (resp.ok) {
          const data = await resp.json();
          if (data.owners && data.owners.length > 0 && data.owners[0]?.emailAddress) {
            driveOwnerEmail = String(data.owners[0].emailAddress).trim().toLowerCase();
          }
          if (data.trashed) {
            const resTrashing = { exists: false, trashed: true, name: data.name, ownerEmail: driveOwnerEmail, error: 'FILE_TRASHED' };
            driveStatusCache.set(spreadsheetId, { timestamp: Date.now(), data: resTrashing });
            return resTrashing;
          }
          const resOk = {
            exists: true,
            trashed: false,
            name: data.name,
            ownerEmail: driveOwnerEmail,
          };
          driveStatusCache.set(spreadsheetId, { timestamp: Date.now(), data: resOk });
          return resOk;
        } else {
          if (resp.status === 404) driveError = 'FILE_NOT_FOUND';
          else if (resp.status === 403) driveError = 'PERMISSION_DENIED';
          else driveError = `DRIVE_HTTP_${resp.status}`;
        }
      } catch (e: any) {
        driveError = e?.message || 'DRIVE_FETCH_ERROR';
      }

      // 2. Fallback: Kiểm tra trực tiếp qua Sheets API v4
      try {
        const sheetsUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=spreadsheetId,properties.title`;
        const sheetsResp = await fetch(sheetsUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (sheetsResp.ok) {
          const sData = await sheetsResp.json();
          const resSheets = {
            exists: true,
            trashed: false,
            name: sData.properties?.title || 'Kho Sách Gia Đình',
            ownerEmail: driveOwnerEmail,
          };
          driveStatusCache.set(spreadsheetId, { timestamp: Date.now(), data: resSheets });
          return resSheets;
        } else if (sheetsResp.status === 404) {
          const res404 = { exists: false, trashed: false, error: 'FILE_NOT_FOUND' };
          driveStatusCache.set(spreadsheetId, { timestamp: Date.now(), data: res404 });
          return res404;
        } else if (sheetsResp.status === 403) {
          const res403 = { exists: false, trashed: false, error: 'PERMISSION_DENIED' };
          driveStatusCache.set(spreadsheetId, { timestamp: Date.now(), data: res403 });
          return res403;
        }
      } catch (sheetErr) {
        log.warn('[DriveSync] Sheets API status check fallback error:', sheetErr);
      }

      // Nếu cả Drive API và Sheets API đều không thành công, tệp không tồn tại hoặc người dùng không có quyền
      const finalError = driveError || 'FILE_INACCESSIBLE';
      const resFail = { exists: false, trashed: false, name: undefined, ownerEmail: driveOwnerEmail, error: finalError };
      driveStatusCache.set(spreadsheetId, { timestamp: Date.now(), data: resFail });
      return resFail;
    } catch (err: any) {
      log.warn('[DriveSync] checkSpreadsheetStatusOnDrive network error:', err);
      return { exists: false, trashed: false, error: err?.message || 'NETWORK_ERROR' };
    }
  })().finally(() => {
    if (driveStatusInFlight.get(spreadsheetId) === run) {
      driveStatusInFlight.delete(spreadsheetId);
    }
  });

  driveStatusInFlight.set(spreadsheetId, run);
  return run;
}

/**
 * Gắn nhãn com.khosach.app vào thuộc tính ẩn appProperties của tệp trên Google Drive
 */
export async function tagSpreadsheetAsAppCreated(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  try {
    await fetch(`https://www.googleapis.com/drive/v3/files/${spreadsheetId}?fields=id,name,appProperties&supportsAllDrives=true`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        appProperties: {
          khosach_app_id: 'com.khosach.app',
          app_id: 'com.khosach.app',
          app: 'com.khosach.app',
          created_by: 'com.khosach.app',
          workspace_type: 'family_library',
          status: 'active',
        },
      }),
    });
  } catch (err) {
    log.warn('[DriveSync] Gắn thẻ appProperties thất bại:', err);
  }
}

/**
 * Kiểm tra xác thực một Google Sheet xem có phải là file do App Tủ Sách Gia Đình tạo hay không.
 * Lọc theo điều kiện nhãn com.khosach.app
 */
export async function isBookLibrarySpreadsheet(
  _accessToken: string,
  _spreadsheetId: string,
  appProps?: any
): Promise<boolean> {
  return Boolean(
    appProps &&
      (appProps['khosach_app_id'] === 'com.khosach.app' ||
        appProps['app_id'] === 'com.khosach.app' ||
        appProps['app'] === 'com.khosach.app' ||
        appProps[APP_PROPERTY_KEY] === APP_PROPERTY_VALUE)
  );
}

/**
 * Lấy các Google Sheet Drive API cho phép ứng dụng nhìn thấy, gồm file được chia sẻ,
 * file có appProperties com.khosach.app và file bảng tính khả dụng.
 */
export async function fetchUserSpreadsheetsFromDrive(
  accessToken: string
): Promise<SpreadsheetInfo[]> {
  const map = new Map<string, SpreadsheetInfo>();

  // Nạp sẵn các file đã từng lưu trong máy trước (tức thì 0ms)
  getKnownSpreadsheets().forEach((s) => map.set(s.id, s));

  if (!accessToken) {
    return Array.from(map.values());
  }

  // Quét đa nguồn: Lọc trực tiếp theo nhãn appProperties ngầm com.khosach.app, File sở hữu và File chia sẻ
  const queries = [
    `appProperties has { key='khosach_app_id' and value='com.khosach.app' } and trashed = false`,
    `appProperties has { key='app_id' and value='com.khosach.app' } and trashed = false`,
    `appProperties has { key='app' and value='com.khosach.app' } and trashed = false`,
    `appProperties has { key='${APP_PROPERTY_KEY}' and value='${APP_PROPERTY_VALUE}' } and trashed = false`,
    "trashed = false and mimeType = 'application/vnd.google-apps.spreadsheet'",
    "sharedWithMe = true and trashed = false",
    "sharedWithMe = true",
    "trashed = false",
  ];

  await Promise.all(
    queries.map(async (q) => {
      try {
        const url = new URL('https://www.googleapis.com/drive/v3/files');
        url.searchParams.set('pageSize', '50');
        url.searchParams.set('fields', 'files(id,name,webViewLink,trashed,modifiedTime,appProperties,sharedWithMeTime,mimeType)');
        url.searchParams.set('orderBy', 'modifiedTime desc');
        url.searchParams.set('supportsAllDrives', 'true');
        url.searchParams.set('includeItemsFromAllDrives', 'true');
        url.searchParams.set('q', q);

        const response = await fetch(url.toString(), {
          headers: { Authorization: `Bearer ${accessToken}` },
        });

        if (!response.ok) {
          return;
        }

        const data = await response.json();
        for (const file of data.files || []) {
          if (!file.id || file.trashed) continue;
          if (file.mimeType && file.mimeType !== 'application/vnd.google-apps.spreadsheet') {
            continue;
          }
          map.set(file.id, {
            id: file.id,
            name: file.name || 'Kho Sách Gia Đình',
            webViewLink: file.webViewLink || `https://docs.google.com/spreadsheets/d/${file.id}/edit`,
          });
        }
      } catch (err) {
        log.warn('[DriveSync] Quét danh sách Google Sheet từ Drive gặp lỗi:', err);
      }
    })
  );

  const savedSheetId = (() => {
    try {
      return (JSON.parse(localStorage.getItem('library_spreadsheet_info_v2') || 'null') as SpreadsheetInfo | null)?.id;
    } catch {
      return undefined;
    }
  })();
  const verifiedList = Array.from(map.values()).sort((a, b) => {
    if (a.id === savedSheetId) return -1;
    if (b.id === savedSheetId) return 1;
    return 0;
  });

  // Lưu danh sách file vào LocalStorage
  try {
    localStorage.setItem(KNOWN_SPREADSHEETS_STORAGE_KEY, JSON.stringify(verifiedList));
  } catch {}

  return verifiedList;
}

export async function findOrCreateLibrarySpreadsheet(
  accessToken: string,
  userEmail: string,
  customTitle = 'Kho Sách Cá Nhân'
): Promise<SpreadsheetInfo> {
  // BƯỚC 1: Tìm kiếm xem tài khoản đã có file phù hợp hay chưa
  try {
    const allSheets = await fetchUserSpreadsheetsFromDrive(accessToken);
    
    // Ưu tiên 1: File đã gắn thẻ appProperties
    let matched = allSheets.find((f: any) => f.appProperties && f.appProperties[APP_PROPERTY_KEY] === APP_PROPERTY_VALUE);

    // Ưu tiên 2: File có tên "Tu sach gia dinh", "Tủ sách gia đình", hoặc customTitle
    if (!matched) {
      matched = allSheets.find((f) => 
        f.name === customTitle ||
        f.name.toLowerCase().includes('tu sach') ||
        f.name.toLowerCase().includes('tủ sách') ||
        f.name.toLowerCase().includes('kho sach') ||
        f.name.toLowerCase().includes('kho sách')
      );
    }

    if (!matched && allSheets.length > 0) {
      matched = allSheets[0];
    }

    if (matched) {
      log.info(`[DriveSync] Đã tìm thấy Google Sheet phù hợp: ${matched.name} (${matched.id})`);
      await ensureSpreadsheetTabs(accessToken, matched.id, userEmail);
      applySheetColumnVisibility(accessToken, matched.id).catch(() => {});
      const info: SpreadsheetInfo = {
        id: matched.id,
        name: matched.name,
        webViewLink: matched.webViewLink || `https://docs.google.com/spreadsheets/d/${matched.id}/edit`,
        isNew: false,
      };
      saveKnownSpreadsheet(info);
      tagSpreadsheetAsAppCreated(accessToken, matched.id).catch(() => {});
      return info;
    }
  } catch (err) {
    log.warn('[DriveSync] Quét file trên Drive thất bại, tiến hành tạo mới:', err);
  }

  // BƯỚC 2: Tự động tạo mới Google Sheet và gắn thẻ appProperties
  return await createNewLibrarySpreadsheet(accessToken, userEmail, customTitle);
}

/**
 * Tạo mới trực tiếp một Google Sheet theo tên tùy chỉnh (Dùng Drive API + Sheets API đồng bộ 100%)
 */
export async function createNewLibrarySpreadsheet(
  accessToken: string,
  userEmail: string,
  customTitle = 'Kho Sách Cá Nhân'
): Promise<SpreadsheetInfo> {
  log.info(`[DriveSync] Đang tạo mới Google Sheet tốc độ cao: "${customTitle}"...`);
  
  let spreadsheetId = '';
  let webViewLink = '';
  let activeToken = accessToken;

  // 1. Tạo trực tiếp Spreadsheet có sẵn 2 Tab (Khosach & __CONFIG__) qua Sheets API v4
  const createUrl = 'https://sheets.googleapis.com/v4/spreadsheets';
  const createPayload = {
    properties: {
      title: customTitle,
    },
    sheets: [
      {
        properties: {
          title: KHOSACH_SHEET_TITLE,
          gridProperties: { frozenRowCount: 1 },
        },
      },
      {
        properties: {
          title: MASTER_CONFIG_SHEET_TITLE,
          hidden: true,
          gridProperties: { rowCount: 30, columnCount: 5 },
        },
      },
    ],
  };

  let createResp = await fetch(createUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${activeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(createPayload),
  });

  if (createResp.status === 401) {
    const freshToken = await getAccessToken(true);
    if (freshToken) {
      activeToken = freshToken;
      createResp = await fetch(createUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(createPayload),
      });
    }
  }

  if (createResp.ok) {
    const createdData = await createResp.json();
    spreadsheetId = createdData.spreadsheetId;
    webViewLink = createdData.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
  } else {
    // Fallback: Thử tạo qua Drive API nếu Sheets API gặp trở ngại
    try {
      const driveCreateResp = await fetch('https://www.googleapis.com/drive/v3/files', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: customTitle,
          mimeType: 'application/vnd.google-apps.spreadsheet',
          appProperties: {
            [APP_PROPERTY_KEY]: APP_PROPERTY_VALUE,
            created_by: APP_PROPERTY_VALUE,
          },
        }),
      });

      if (driveCreateResp.ok) {
        const driveData = await driveCreateResp.json();
        spreadsheetId = driveData.id;
        webViewLink = driveData.webViewLink || `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
        await ensureSpreadsheetTabs(activeToken, spreadsheetId, userEmail);
      }
    } catch (err) {
      log.warn('[DriveSync] Drive API fallback create error:', err);
    }
  }

  if (!spreadsheetId) {
    throw new Error('Không thể tạo file Google Sheet. Vui lòng kiểm tra quyền truy cập Google.');
  }

  // Gắn tag appProperties trên Google Drive và ghi tiêu đề dòng 1
  tagSpreadsheetAsAppCreated(activeToken, spreadsheetId).catch(() => {});
  await initializeSheetHeaders(activeToken, spreadsheetId, userEmail, customTitle);
  applySheetColumnVisibility(activeToken, spreadsheetId).catch(() => {});

  const result: SpreadsheetInfo = {
    id: spreadsheetId,
    name: customTitle,
    webViewLink,
    isNew: true,
  };

  saveKnownSpreadsheet(result);
  return result;
}

/**
 * Xóa một file Google Sheet khỏi Google Drive
 */
export async function deleteDriveSpreadsheet(
  accessToken: string,
  fileId: string
): Promise<void> {
  removeKnownSpreadsheet(fileId);
  const resp = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!resp.ok && resp.status !== 404) {
    const errJson = await resp.json().catch(() => ({}));
    if (resp.status === 401) {
      throw new Error('Phiên đăng nhập Google đã hết hạn. Vui lòng bấm Đăng nhập lại.');
    }
    throw new Error(errJson?.error?.message || `Không thể xóa file trên Drive (${resp.status})`);
  }
}

/**
 * Đảm bảo cả 2 Tab ("Khosach" và "__CONFIG__") đều tồn tại trong Google Sheet
 */
async function ensureSpreadsheetTabs(accessToken: string, spreadsheetId: string, userEmail: string) {
  try {
    const metaResp = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!metaResp.ok) return;

    const meta = await metaResp.json();
    const sheets: any[] = meta.sheets || [];
    const hasKhosach = sheets.some((s) => s.properties?.title === KHOSACH_SHEET_TITLE);
    const masterConfigSheet = sheets.find((s) => s.properties?.title === MASTER_CONFIG_SHEET_TITLE);
    const legacyConfigSheet = sheets.find((s) => s.properties?.title === 'Config');

    const requests: any[] = [];

    // 1. Nếu chưa có Tab Khosach:
    if (!hasKhosach) {
      const defaultSheet = sheets.find(
        (s) => s.properties?.title !== MASTER_CONFIG_SHEET_TITLE && s.properties?.title !== 'Config'
      );
      if (defaultSheet && defaultSheet.properties?.sheetId !== undefined) {
        requests.push({
          updateSheetProperties: {
            properties: {
              sheetId: defaultSheet.properties.sheetId,
              title: KHOSACH_SHEET_TITLE,
              index: 0,
              gridProperties: { frozenRowCount: 1 },
            },
            fields: 'title,index,gridProperties.frozenRowCount',
          },
        });
      } else {
        requests.push({
          addSheet: {
            properties: { title: KHOSACH_SHEET_TITLE, index: 0, gridProperties: { frozenRowCount: 1 } },
          },
        });
      }
    }

    // 2. Nếu chưa có Tab __CONFIG__:
    if (!masterConfigSheet) {
      if (legacyConfigSheet && legacyConfigSheet.properties?.sheetId !== undefined) {
        // Chuyển đổi tab Config cũ sang __CONFIG__ chuẩn (mặc định ẩn an toàn)
        requests.push({
          updateSheetProperties: {
            properties: {
              sheetId: legacyConfigSheet.properties.sheetId,
              title: MASTER_CONFIG_SHEET_TITLE,
              hidden: true,
              gridProperties: { rowCount: 30, columnCount: 5 },
            },
            fields: 'title,hidden,gridProperties',
          },
        });
      } else {
        requests.push({
          addSheet: {
            properties: {
              title: MASTER_CONFIG_SHEET_TITLE,
              index: 1,
              hidden: true,
              gridProperties: { rowCount: 30, columnCount: 5 },
            },
          },
        });
      }
    } else if (!masterConfigSheet.properties?.hidden) {
      // Đảm bảo tab __CONFIG__ luôn được ẩn an toàn để tránh user vô tình sửa
      requests.push({
        updateSheetProperties: {
          properties: {
            sheetId: masterConfigSheet.properties.sheetId,
            hidden: true,
          },
          fields: 'hidden',
        },
      });
    }

    if (requests.length > 0) {
      await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requests }),
      });
      // Chỉ khởi tạo headers nếu thực sự THIẾU Tab Khosach hoặc THIẾU Tab __CONFIG__
      // TUYỆT ĐỐI KHÔNG gọi initializeSheetHeaders nếu tab __CONFIG__ đã tồn tại (ví dụ chỉ đổi thuộc tính hidden)
      if (!hasKhosach || !masterConfigSheet) {
        await initializeSheetHeaders(accessToken, spreadsheetId, userEmail);
      }
    }

    // 3. Dọn dẹp các Tab thừa ngoài Khosach và __CONFIG__ (xóa tab Config cũ nếu đã có __CONFIG__)
    const metaResp2 = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (metaResp2.ok) {
      const meta2 = await metaResp2.json();
      const sheets2: any[] = meta2.sheets || [];
      const extraSheets = sheets2.filter(
        (s) => s.properties?.title !== KHOSACH_SHEET_TITLE && s.properties?.title !== MASTER_CONFIG_SHEET_TITLE
      );
      if (extraSheets.length > 0 && sheets2.length > extraSheets.length) {
        const deleteRequests = extraSheets.map((s) => ({
          deleteSheet: { sheetId: s.properties.sheetId },
        }));
        await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ requests: deleteRequests }),
        });
      }
    }

    // Tự động đảm bảo các cột hiển thị được tối ưu mặc định cho file
    applySheetColumnVisibility(accessToken, spreadsheetId).catch(() => {});
  } catch (err) {
    log.warn('[DriveSync] ensureSpreadsheetTabs skipped:', err);
  }
}

/**
 * Ghi trạng thái Master Workspace và phân quyền trực tiếp vào Tab ẩn __CONFIG__ của Google Sheet
 * Ma trận chuẩn 10 hàng x 2 cột (Dải ô A1:B10), TUYỆT ĐỐI KHÔNG CÓ AUDIT LOGS.
 */
export async function saveMasterSyncStateToGoogleSheet(
  accessToken: string,
  fileId: string,
  state: Partial<SheetConfigMetadata> & {
    activeFileId?: string;
    adminEmail?: string;
    members?: FamilyMember[];
  }
): Promise<boolean> {
  try {
    if (!accessToken || !fileId) return false;
    clearSyncCaches(fileId);

    const nowIso = state.updatedAt || new Date().toISOString();
    const nowVi = state.updatedAtVi || formatVietnameseFullDate(nowIso);
    const linkedIso = state.linkedTimestamp || nowIso;
    const linkedVi = state.linkedLocalTimeVi || formatVietnameseFullDate(linkedIso);

    // Defensive: Nếu không truyền danh sách thành viên hoặc mảng rỗng nhưng trên sheet đã có thành viên,
    // đọc lại từ sheet để bảo toàn (trừ khi hành động là xóa hẳn hoặc hủy liên kết)
    let existing: { metadata: SheetConfigMetadata; members: FamilyMember[] } | null = null;
    try {
      existing = await readMasterSyncStateFromGoogleSheet(accessToken, fileId);
    } catch {}

    let finalMembers = state.members;
    let resolvedAdminEmail = (state.adminEmail || '').trim().toLowerCase();
    let resolvedFileName = (state.activeFileName || '').trim();

    // 1. NGUYÊN TẮC BẤT DI BẤT DỊCH: ADMIN EMAIL LÀ CỐ ĐỊNH, KHÔNG BAO GIỜ BỊ GHI ĐÈ BỞI THÀNH VIÊN
    // Nếu sheet đã có adminEmail trước đó, GIỮ NGUYÊN TUYỆT ĐỐI!
    if (existing?.metadata?.adminEmail && existing.metadata.adminEmail.trim()) {
      resolvedAdminEmail = existing.metadata.adminEmail.trim().toLowerCase();
    } else {
      // Nếu chưa có trong metadata, thử đọc trực tiếp chủ sở hữu (owner) từ Drive API
      try {
        const driveStatus = await checkSpreadsheetStatusOnDrive(accessToken, fileId);
        if (driveStatus.ownerEmail) {
          resolvedAdminEmail = driveStatus.ownerEmail.trim().toLowerCase();
        }
      } catch {}
    }

    // BẢO VỆ TUYỆT ĐỐI DANH SÁCH THÀNH VIÊN (ZERO-ACCIDENTAL-WIPE):
    if (!finalMembers || (Array.isArray(finalMembers) && finalMembers.length === 0)) {
      if (existing?.members && existing.members.length > 0) {
        if (state.lastAction !== 'unlink' && state.lastAction !== 'switch') {
          finalMembers = existing.members;
        }
      } else {
        // Fallback đọc trực tiếp ô B9 (Members JSON) từ Google Sheet
        try {
          const b9Resp = await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${fileId}/values/${encodeURIComponent(MASTER_CONFIG_SHEET_TITLE + '!B9')}`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          if (b9Resp.ok) {
            const b9Data = await b9Resp.json();
            const rawB9 = b9Data?.values?.[0]?.[0];
            if (typeof rawB9 === 'string' && rawB9.trim().startsWith('[')) {
              const parsedB9 = JSON.parse(rawB9);
              if (Array.isArray(parsedB9) && parsedB9.length > 0) {
                finalMembers = parsedB9;
              }
            }
          }
        } catch {}
      }
    }

    if (!resolvedFileName || resolvedFileName === 'Kho Sách Gia Đình') {
      if (existing?.metadata?.activeFileName && existing.metadata.activeFileName !== 'Kho Sách Gia Đình') {
        resolvedFileName = existing.metadata.activeFileName;
      }
    }

    // Tự động đối chiếu tên thật trực tiếp từ Google Drive / Sheets API để không bao giờ bị gán nhầm tên mặc định
    if (!resolvedFileName || resolvedFileName === 'Kho Sách Gia Đình') {
      try {
        const liveDriveStatus = await checkSpreadsheetStatusOnDrive(accessToken, fileId);
        if (liveDriveStatus.name && liveDriveStatus.name.trim()) {
          resolvedFileName = liveDriveStatus.name.trim();
        }
        if (!resolvedAdminEmail && liveDriveStatus.ownerEmail) {
          resolvedAdminEmail = liveDriveStatus.ownerEmail.trim().toLowerCase();
        }
      } catch {}
    }

    // 2. NGUYÊN TẮC VÀNG: TOÀN BỘ WORKSPACE CHỈ CÓ DUY NHẤT 1 VỊ TRÍ OWNER (LÀ ADMIN GỐC)
    // Lọc trùng lặp và tự động sửa các tài khoản bị gán nhầm vai trò Owner về đúng Editor
    const memberMap = new Map<string, FamilyMember>();
    for (const m of (finalMembers || [])) {
      const em = (m.email || '').trim().toLowerCase();
      if (!em || !em.includes('@')) continue;
      // Nếu không phải admin gốc mà lại mang role 'Owner' (do lỗi phiên trước gây ra) -> Tự động sửa lại thành 'Editor'
      const role = (resolvedAdminEmail && em === resolvedAdminEmail)
        ? 'Owner'
        : (m.role === 'Owner' ? 'Editor' : m.role);

      memberMap.set(em, {
        ...m,
        email: em,
        role,
        addedAt: m.addedAt || nowIso,
      });
    }

    // Đảm bảo Admin gốc luôn luôn có mặt trong danh sách với vai trò Owner
    if (resolvedAdminEmail && resolvedAdminEmail.includes('@')) {
      const existingAdmin = memberMap.get(resolvedAdminEmail);
      memberMap.set(resolvedAdminEmail, {
        ...existingAdmin,
        email: resolvedAdminEmail,
        role: 'Owner',
        addedAt: existingAdmin?.addedAt || nowIso,
        apiKeys: existingAdmin?.apiKeys,
        apiKey: existingAdmin?.apiKey,
        ...(existingAdmin?.shareKeys !== undefined ? { shareKeys: existingAdmin.shareKeys } : {}),
        ...(existingAdmin?.apiKeyUpdatedAt ? { apiKeyUpdatedAt: existingAdmin.apiKeyUpdatedAt } : {}),
      });
    }

    const members = Array.from(memberMap.values()).map((m) => ({
      email: m.email,
      role: m.role,
      addedAt: m.addedAt,
      ...(m.shareKeys !== undefined ? { shareKeys: m.shareKeys } : {}),
      ...(m.apiKeyUpdatedAt ? { apiKeyUpdatedAt: m.apiKeyUpdatedAt } : {}),
    }));

    const resolvedLinkedEmail = state.linkedAccountEmail || resolvedAdminEmail || '';

    const userApiKeys: Record<string, string[]> = {
      ...(state.userApiKeys || {}),
      ...(state.customSettings?.userApiKeys || {}),
    };

    for (const m of (finalMembers || [])) {
      const email = (m.email || '').trim().toLowerCase();
      if (!email) continue;
      if (Array.isArray(m.apiKeys)) {
        const cleanMemberKeys = m.apiKeys.map((k) => String(k || '').trim()).filter(Boolean);
        if (cleanMemberKeys.length > 0) {
          userApiKeys[email] = cleanMemberKeys;
        } else {
          delete userApiKeys[email];
        }
      } else if (m.apiKey && typeof m.apiKey === 'string' && m.apiKey.trim()) {
        userApiKeys[email] = [m.apiKey.trim()];
      }
    }

    const coreMetadataPayload = JSON.stringify({
      schemaVersion: 2,
      status: state.status || 'active',
      lastAction: state.lastAction || 'link',
      activeFileId: state.activeFileId || fileId,
      activeFileName: resolvedFileName || 'Kho Sách Gia Đình',
      activeFileUrl: state.activeFileUrl || `https://docs.google.com/spreadsheets/d/${fileId}/edit`,
      adminEmail: resolvedAdminEmail,
      linkedAccountEmail: resolvedLinkedEmail,
      linkedTimestamp: linkedIso,
      linkedLocalTimeVi: linkedVi,
      updatedAt: nowIso,
      updatedAtVi: nowVi,
    });

    const cleanCustomSettings = { ...(state.customSettings || {}) };
    delete cleanCustomSettings.userApiKeys;
    delete cleanCustomSettings.zlibraryConfig;

    const resolvedZLibraryConfig =
      state.zlibraryConfig !== undefined
        ? toSharedZLibraryConfig(state.zlibraryConfig)
        : existing?.metadata?.zlibraryConfig
          ? toSharedZLibraryConfig(existing.metadata.zlibraryConfig)
          : undefined;

    const customSettingsPayload = JSON.stringify({
      ignoredDuplicatePairs: state.ignoredDuplicatePairs || [],
      customSettings: cleanCustomSettings,
    });

    const values: (string | number)[][] = [
      ['__METADATA_JSON__', coreMetadataPayload],
      ['Vault Name', resolvedFileName || 'Kho Sách Gia Đình'],
      ['Admin Email', resolvedAdminEmail],
      ['Linked Account', resolvedLinkedEmail],
      ['Status', state.status || 'active'],
      ['Last Action', state.lastAction || 'link'],
      ['Linked Timestamp', linkedVi],
      ['Updated At', nowVi],
      ['Members JSON', JSON.stringify(members)],
      ['Custom Settings', customSettingsPayload],
      ['User API Keys JSON', JSON.stringify(userApiKeys)],
      ...(resolvedZLibraryConfig
        ? [['Z-Library Config JSON', JSON.stringify(resolvedZLibraryConfig)]]
        : []),
    ];

    const batchUrl = `https://sheets.googleapis.com/v4/spreadsheets/${fileId}/values:batchUpdate`;
    const writeData = () =>
      fetch(batchUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: [
            {
              range: `${MASTER_CONFIG_SHEET_TITLE}!A1:B${values.length}`,
              majorDimension: 'ROWS',
              values: values,
            },
          ],
        }),
      });

    let updateRes = await writeData();

    // Nếu tab __CONFIG__ chưa tồn tại (HTTP 400), tự động tạo mới tab rồi thử ghi lại
    if (!updateRes.ok && updateRes.status === 400) {
      log.warn('[DriveSync] Tab __CONFIG__ chưa tồn tại, tự động tạo mới...');
      const createRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${fileId}:batchUpdate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requests: [
            {
              addSheet: {
                properties: {
                  title: MASTER_CONFIG_SHEET_TITLE,
                  hidden: true,
                  gridProperties: { rowCount: 30, columnCount: 5 },
                },
              },
            },
          ],
        }),
      });

      if (createRes.ok) {
        updateRes = await writeData();
      }
    }

    if (updateRes.ok) {
      readStateCache.set(fileId, {
        timestamp: Date.now(),
        data: {
          metadata: {
            schemaVersion: 2,
            status: state.status || 'active',
            lastAction: state.lastAction || 'link',
            activeFileId: state.activeFileId || fileId,
            activeFileName: resolvedFileName || 'Kho Sách Gia Đình',
            activeFileUrl: state.activeFileUrl || `https://docs.google.com/spreadsheets/d/${fileId}/edit`,
            adminEmail: resolvedAdminEmail,
            linkedAccountEmail: resolvedLinkedEmail,
            linkedTimestamp: linkedIso,
            linkedLocalTimeVi: linkedVi,
            updatedAt: nowIso,
            updatedAtVi: nowVi,
            appName: 'Kho Sách',
            appVersion: CURRENT_APP_VERSION,
            ignoredDuplicatePairs: state.ignoredDuplicatePairs || [],
            userApiKeys,
            ...(resolvedZLibraryConfig ? { zlibraryConfig: resolvedZLibraryConfig } : {}),
            customSettings: cleanCustomSettings,
          },
          members: finalMembers || members,
        },
      });
    } else {
      clearSyncCaches(fileId);
    }

    return updateRes.ok;
  } catch (err) {
    log.warn('[DriveSync] Lỗi hệ thống khi ghi tab cấu hình __CONFIG__:', err);
    clearSyncCaches(fileId);
    return false;
  }
}

/**
 * Đọc cấu hình Master Workspace và danh sách thành viên trực tiếp từ Tab ẩn __CONFIG__ của Google Sheet
 * Có cơ chế tự động Fallback đọc tab Config cũ nếu file chưa chuyển sang __CONFIG__.
 */
export async function readMasterSyncStateFromGoogleSheet(
  accessToken: string,
  fileId: string,
  bypassCache: boolean = false
): Promise<{
  metadata: SheetConfigMetadata;
  members: FamilyMember[];
} | null> {
  if (!accessToken || !fileId) return null;

  if (!bypassCache) {
    const cached = readStateCache.get(fileId);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      return cached.data;
    }
    const existingInFlight = readStateInFlight.get(fileId);
    if (existingInFlight) {
      return existingInFlight;
    }
  }

  const run = (async (): Promise<{
    metadata: SheetConfigMetadata;
    members: FamilyMember[];
  } | null> => {
    try {
      // 1. Thử đọc dải ô cấu hình chuẩn từ tab ẩn __CONFIG__!A1:B20
      const configRange = `${MASTER_CONFIG_SHEET_TITLE}!A1:B20`;
      log.debug(`[Debug] Đang đọc config từ: ${fileId}, Range: ${configRange}`);
      const res = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${fileId}/values/${encodeURIComponent(configRange)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      log.debug(`[Debug] Kết quả đọc config (OK: ${res.ok}, Status: ${res.status})`);


    if (res.ok) {
      const data = await res.json();
      const rows: any[][] = data.values || [];
      if (rows.length > 0) {
        const kvMap = new Map<string, any>();
        let metadataParsed: any = {};

        for (const row of rows) {
          if (row[0] !== undefined) {
            const key = String(row[0]).trim().toLowerCase();
            const val = row[1];
            kvMap.set(key, val);
            if (key === '__metadata_json__' && typeof val === 'string') {
              try {
                metadataParsed = JSON.parse(val) || {};
              } catch {}
            }
          }
        }

        // Đọc danh sách members
        let membersList: FamilyMember[] = [];
        const rawMembers = kvMap.get('members json') || kvMap.get('members');
        if (typeof rawMembers === 'string') {
          try {
            const parsed = JSON.parse(rawMembers);
            if (Array.isArray(parsed)) membersList = parsed;
          } catch {}
        }
        if (membersList.length === 0 && Array.isArray(metadataParsed.members)) {
          membersList = metadataParsed.members;
        }

        // Đọc custom settings / ignoredDuplicatePairs / userApiKeys / categoriesList
        let ignoredDuplicatePairs: string[] = [];
        let userApiKeysMap: Record<string, string[]> = {};
        let parsedCustomSettings: Record<string, any> = {};
        const rawCustom = kvMap.get('custom settings');
        if (typeof rawCustom === 'string') {
          try {
            const parsed = JSON.parse(rawCustom);
            if (parsed.customSettings && typeof parsed.customSettings === 'object') {
              parsedCustomSettings = { ...parsed.customSettings };
            }
            if (Array.isArray(parsed.ignoredDuplicatePairs)) {
              ignoredDuplicatePairs = parsed.ignoredDuplicatePairs;
            }
            if (parsed.userApiKeys && typeof parsed.userApiKeys === 'object') {
              userApiKeysMap = { ...userApiKeysMap, ...parsed.userApiKeys };
            } else if (parsed.customSettings?.userApiKeys && typeof parsed.customSettings.userApiKeys === 'object') {
              userApiKeysMap = { ...userApiKeysMap, ...parsed.customSettings.userApiKeys };
            }
          } catch {}
        }
        if (ignoredDuplicatePairs.length === 0 && Array.isArray(metadataParsed.ignoredDuplicatePairs)) {
          ignoredDuplicatePairs = metadataParsed.ignoredDuplicatePairs;
        }
        delete parsedCustomSettings.userApiKeys;
        let parsedZLibraryConfig: SharedZLibraryConfig | undefined =
          normalizeSharedZLibraryConfig(parsedCustomSettings.zlibraryConfig) || undefined;
        delete parsedCustomSettings.zlibraryConfig;

        // Đọc từ hàng 'User API Keys JSON'
        const rawUserApiKeys = kvMap.get('user api keys json') || kvMap.get('user api keys');
        if (typeof rawUserApiKeys === 'string') {
          try {
            const parsed = JSON.parse(rawUserApiKeys);
            if (parsed && typeof parsed === 'object') {
              userApiKeysMap = { ...userApiKeysMap, ...parsed };
            }
          } catch {}
        }

        // Đọc từ hàng 'Z-Library Config JSON'
        const rawZLibraryConfig =
          kvMap.get('z-library config json') ||
          kvMap.get('zlibrary config json') ||
          kvMap.get('zlibrary config');
        if (typeof rawZLibraryConfig === 'string') {
          try {
            const parsed = JSON.parse(rawZLibraryConfig);
            const normalized = normalizeSharedZLibraryConfig(parsed);
            if (normalized) parsedZLibraryConfig = normalized;
          } catch {}
        }

        // Đọc từ metadataParsed nếu có
        if (metadataParsed.userApiKeys && typeof metadataParsed.userApiKeys === 'object') {
          userApiKeysMap = { ...userApiKeysMap, ...metadataParsed.userApiKeys };
        }
        if (!parsedZLibraryConfig && metadataParsed.zlibraryConfig) {
          parsedZLibraryConfig = normalizeSharedZLibraryConfig(metadataParsed.zlibraryConfig) || undefined;
        }

        // Đồng bộ ngược lại vào từng member nếu member có apiKeys
        for (const m of membersList) {
          const em = m.email.trim().toLowerCase();
          if (m.apiKeys && Array.isArray(m.apiKeys) && m.apiKeys.length > 0) {
            userApiKeysMap[em] = m.apiKeys;
          } else if (m.apiKey && typeof m.apiKey === 'string' && m.apiKey.trim()) {
            if (!userApiKeysMap[em]) userApiKeysMap[em] = [m.apiKey.trim()];
          } else if (userApiKeysMap[em] && userApiKeysMap[em].length > 0) {
            m.apiKeys = userApiKeysMap[em];
            m.apiKey = userApiKeysMap[em][0] || '';
          }
        }

        let effectiveAdmin = (metadataParsed.adminEmail || kvMap.get('admin email') || '').trim().toLowerCase();

        // Tự động phát hiện và sửa chữa triệt để nếu phát hiện có từ 2 Owner trở lên
        const ownerCount = membersList.filter((m) => m.role === 'Owner').length;
        if (ownerCount > 1) {
          try {
            const driveCheck = await checkSpreadsheetStatusOnDrive(accessToken, fileId);
            if (driveCheck.ownerEmail) {
              effectiveAdmin = driveCheck.ownerEmail.trim().toLowerCase();
            }
          } catch {}
        }

        // Chuẩn hóa membersList: chỉ duy nhất 1 Owner (trùng khớp với Admin gốc)
        if (effectiveAdmin) {
          membersList = membersList.map((m) => {
            const em = (m.email || '').trim().toLowerCase();
            if (em === effectiveAdmin) {
              return { ...m, role: 'Owner' };
            } else if (m.role === 'Owner') {
              return { ...m, role: 'Editor' };
            }
            return m;
          });
        }

        const meta: SheetConfigMetadata = {
          schemaVersion: metadataParsed.schemaVersion || 2,
          status: metadataParsed.status || (kvMap.get('status') as any) || 'active',
          lastAction: metadataParsed.lastAction || (kvMap.get('last action') as any) || 'link',
          activeFileId: fileId,
          activeFileName: metadataParsed.activeFileName || kvMap.get('vault name') || 'Kho Sách Gia Đình',
          activeFileUrl: metadataParsed.activeFileUrl || `https://docs.google.com/spreadsheets/d/${fileId}/edit`,
          adminEmail: effectiveAdmin,
          linkedAccountEmail: metadataParsed.linkedAccountEmail || kvMap.get('linked account') || effectiveAdmin,
          linkedTimestamp: metadataParsed.linkedTimestamp || kvMap.get('linked timestamp') || '',
          linkedLocalTimeVi: metadataParsed.linkedLocalTimeVi || kvMap.get('linked timestamp') || '',
          updatedAt: metadataParsed.updatedAt || kvMap.get('updated at') || '',
          updatedAtVi: metadataParsed.updatedAtVi || kvMap.get('updated at') || '',
          appName: 'Kho Sách',
          appVersion: CURRENT_APP_VERSION,
          ignoredDuplicatePairs,
          userApiKeys: userApiKeysMap,
          ...(parsedZLibraryConfig ? { zlibraryConfig: parsedZLibraryConfig } : {}),
          customSettings: parsedCustomSettings,
        };

        const resultState = { metadata: meta, members: membersList };
        readStateCache.set(fileId, { timestamp: Date.now(), data: resultState });
        return resultState;
      }
    }

    // 2. Fallback: Nếu chưa có tab __CONFIG__, thử đọc từ tab Config cũ
    const legacyUrl = `https://sheets.googleapis.com/v4/spreadsheets/${fileId}/values/Config!E1:F10`;
    const legacyRes = await fetch(legacyUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (legacyRes.ok) {
      const data = await legacyRes.json();
      const rows: any[][] = data.values || [];
      let fallbackStatus: 'active' | 'unlinked' | null = null;
      let fallbackAdmin = '';
      let metaParsed: any = {};

      for (const row of rows) {
        const key = String(row[0] || '').trim().toLowerCase();
        if (key === '__metadata_json__' && row[1]) {
          try {
            metaParsed = JSON.parse(row[1]) || {};
            if (metaParsed.status === 'active' || metaParsed.status === 'unlinked') {
              fallbackStatus = metaParsed.status;
            }
          } catch {}
        }
        if (key === 'status' && (row[1] === 'active' || row[1] === 'unlinked')) {
          fallbackStatus = row[1];
        }
        if (key === 'adminemail' && row[1]) {
          fallbackAdmin = row[1];
        }
      }

      if (fallbackStatus) {
        const membersResp = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${fileId}/values/Config!A:D`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        const membersList: FamilyMember[] = [];
        const fallbackApiKeys: Record<string, string[]> = {};
        if (membersResp.ok) {
          const mData = await membersResp.json();
          const mRows: any[][] = mData.values || [];
          for (let i = 1; i < mRows.length; i++) {
            const r = mRows[i];
            if (!r || !r[0] || !String(r[0]).includes('@')) continue;
            const em = String(r[0]).trim().toLowerCase();
            const role = (r[1] === 'Owner' || r[1] === 'Editor') ? r[1] : 'Viewer';
            const rawKey = r[3] ? String(r[3]).trim() : '';
            const keys = rawKey ? rawKey.split(';').map((k) => k.trim()).filter(Boolean) : [];
            if (keys.length > 0) {
              fallbackApiKeys[em] = keys;
            }
            membersList.push({
              email: em,
              role,
              addedAt: r[2] ? String(r[2]) : new Date().toISOString(),
              apiKey: keys[0] || undefined,
              apiKeys: keys.length > 0 ? keys : undefined,
            });
          }
        }

        const meta: SheetConfigMetadata = {
          ...metaParsed,
          status: fallbackStatus,
          adminEmail: fallbackAdmin || metaParsed.adminEmail || '',
          activeFileId: fileId,
          activeFileName: metaParsed.activeFileName || 'Kho Sách Gia Đình',
          activeFileUrl: `https://docs.google.com/spreadsheets/d/${fileId}/edit`,
          appName: 'Kho Sách',
          updatedAt: metaParsed.updatedAt || new Date().toISOString(),
          userApiKeys: fallbackApiKeys,
        };

        return { metadata: meta, members: membersList };
      }
    }

    return null;
    } catch (err) {
      log.warn('[DriveSync] readMasterSyncStateFromGoogleSheet failed:', err);
      return null;
    }
  })().finally(() => {
    if (readStateInFlight.get(fileId) === run) {
      readStateInFlight.delete(fileId);
    }
  });

  if (!bypassCache) {
    readStateInFlight.set(fileId, run);
  }
  return run;
}

/**
 * Khởi tạo tiêu đề các cột chuẩn tiếng Việt cho các Tab (Khosach và __CONFIG__)
 */
async function initializeSheetHeaders(
  accessToken: string,
  spreadsheetId: string,
  userEmail: string,
  fileName?: string
) {
  try {
    const cleanEmail = (userEmail && userEmail.trim().toLowerCase()) || '';
    let activeFileName = (fileName || '').trim();
    if (!activeFileName || activeFileName === 'Kho Sách Gia Đình') {
      try {
        const liveDriveStatus = await checkSpreadsheetStatusOnDrive(accessToken, spreadsheetId);
        if (liveDriveStatus.name && liveDriveStatus.name.trim()) {
          activeFileName = liveDriveStatus.name.trim();
        }
      } catch {}
    }
    activeFileName = activeFileName || 'Kho Sách Gia Đình';
    const activeFileUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit?usp=drivesdk`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const timeVi = formatVietnameseFullDate(nowMs);

    // 1. Tab Khosach: Kiểm tra xem hàng tiêu đề dòng 1 đã có chưa
    try {
      const headerCheck = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${KHOSACH_SHEET_TITLE}!A1:K1`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const headerData = headerCheck.ok ? await headerCheck.json() : null;
      if (!headerData?.values || headerData.values.length === 0 || !headerData.values[0] || headerData.values[0].length === 0) {
        const khosachHeader = [
          ['ID', 'Tên Sách', 'Tác Giả', 'Thể Loại', 'Nhà Xuất Bản', 'Ngày Cập Nhật', 'Đã AI', 'Ảnh Bìa', 'Tóm Tắt', 'Ngày Tạo', 'Trường đã AI']
        ];
        await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${KHOSACH_SHEET_TITLE}!A1:K1?valueInputOption=USER_ENTERED`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: khosachHeader }),
        });
      } else if (String(headerData.values[0]?.[10] || '').trim() !== 'Trường đã AI') {
        await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${KHOSACH_SHEET_TITLE}!K1?valueInputOption=USER_ENTERED`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: [['Trường đã AI']] }),
        });
      }
      // Tự động áp dụng ẩn các cột kỹ thuật (ID, Ngày Cập Nhật, Đã AI, Ảnh Bìa, Tóm Tắt, Ngày Tạo) và chỉ hiển thị 4 cột người dùng cần xem
      await applySheetColumnVisibility(accessToken, spreadsheetId).catch(() => {});
    } catch {}

    // 2. Tab __CONFIG__: TUYỆT ĐỐI BẢO VỆ DỮ LIỆU ĐANG CÓ
    // Trước khi ghi, kiểm tra xem Tab __CONFIG__ đã có cấu hình hoặc danh sách thành viên hay chưa
    const existingConfig = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
    if (existingConfig && existingConfig.metadata && (existingConfig.metadata.adminEmail || existingConfig.members.length > 0)) {
      log.info('[DriveSync] Tab __CONFIG__ đã có cấu hình và thành viên hợp lệ. Giữ nguyên toàn vẹn dữ liệu.');
      return;
    }

    // Chỉ khởi tạo khi Tab __CONFIG__ thực sự rỗng hoặc chưa từng có cấu hình
    const initialMembers: FamilyMember[] = cleanEmail
      ? [{ email: cleanEmail, role: 'Owner', addedAt: nowIso }]
      : [];

    await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
      status: 'active',
      lastAction: 'create',
      activeFileId: spreadsheetId,
      activeFileName,
      activeFileUrl,
      adminEmail: cleanEmail,
      linkedAccountEmail: cleanEmail,
      linkedTimestamp: nowIso,
      linkedLocalTimeVi: timeVi,
      updatedAt: nowIso,
      updatedAtVi: timeVi,
      members: initialMembers,
      ignoredDuplicatePairs: [],
    });

    // Tab __CONFIG__ đã được khởi tạo hoàn tất chuẩn xác theo mẫu A1:B10.
  } catch (err) {
    log.warn('[DriveSync] Khởi tạo Header dòng 1 hoàn tất có cảnh báo:', err);
  }
}

/**
 * Tối ưu hóa giao diện hiển thị Google Sheet trên ứng dụng Google Drive / Google Sheets:
 * - Ẩn hoàn toàn các cột kỹ thuật gây rối mắt: Cột A (ID), Cột F (Ngày Cập Nhật), Cột G (Đã AI).
 * - Chỉ giữ lại hiển thị 4 cột thông tin người dùng cần xem và nhập:
 *   + Cột B: Tên Sách (độ rộng rộng rãi 280px)
 *   + Cột C: Tác Giả (độ rộng 180px)
 *   + Cột D: Thể Loại (độ rộng 150px)
 *   + Cột E: Nhà Xuất Bản (độ rộng 170px)
 * - Khóa cố định hàng tiêu đề 1 (Freeze row 1)
 * - Định dạng nền và chữ đậm thanh lịch cho 4 cột tiêu đề hiển thị
 * - Đảm bảo tab cấu hình nội bộ __CONFIG__ luôn ở trạng thái ẩn an toàn
 */
const sheetOptimizationInFlight = new Map<string, Promise<boolean>>();
const sheetOptimizationDone = new Set<string>();

const SHEET_COLUMNS_OPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function hasSheetColumnsOptimizedCache(spreadsheetId: string): boolean {
  if (!spreadsheetId) return false;
  if (sheetOptimizationDone.has(spreadsheetId)) return true;
  try {
    const storageKey = `sheet_columns_optimized_v3_${spreadsheetId}`;
    const savedRaw = localStorage.getItem(storageKey);
    if (savedRaw) {
      const savedAt = savedRaw === 'true' ? Date.now() : Number(savedRaw);
      if (Number.isFinite(savedAt) && Date.now() - savedAt < SHEET_COLUMNS_OPT_TTL_MS) {
        sheetOptimizationDone.add(spreadsheetId);
        return true;
      }
    }
    if (sessionStorage.getItem(storageKey)) {
      sheetOptimizationDone.add(spreadsheetId);
      return true;
    }
  } catch {}
  return false;
}

export async function applySheetColumnVisibility(
  accessToken: string,
  spreadsheetId: string,
  force: boolean = false
): Promise<boolean> {
  if (!accessToken || !spreadsheetId) return false;
  if (!force) {
    if (hasSheetColumnsOptimizedCache(spreadsheetId)) {
      return true;
    }
    const inFlight = sheetOptimizationInFlight.get(spreadsheetId);
    if (inFlight) {
      return inFlight;
    }
  }

  const runTask = async (): Promise<boolean> => {
    try {
    const metaResp = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets(properties(sheetId,title,hidden,gridProperties))`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!metaResp.ok) return false;

    const meta = await metaResp.json();
    const sheets: any[] = meta.sheets || [];
    const khosachSheet = sheets.find((s) => s.properties?.title === KHOSACH_SHEET_TITLE);
    if (!khosachSheet || khosachSheet.properties?.sheetId === undefined) {
      return false;
    }

    const khosachSheetId = khosachSheet.properties.sheetId;
    const totalCols = khosachSheet.properties?.gridProperties?.columnCount || 11;
    const safeEndIndex = Math.max(11, totalCols);

    const requests: any[] = [
      // 1. Ẩn cột A (ID) - index 0 đến 1
      {
        updateDimensionProperties: {
          range: {
            sheetId: khosachSheetId,
            dimension: 'COLUMNS',
            startIndex: 0,
            endIndex: 1,
          },
          properties: {
            hiddenByUser: true,
          },
          fields: 'hiddenByUser',
        },
      },
      // 2. Cột B (Tên Sách) - index 1 đến 2: HIỆN, độ rộng 280px
      {
        updateDimensionProperties: {
          range: {
            sheetId: khosachSheetId,
            dimension: 'COLUMNS',
            startIndex: 1,
            endIndex: 2,
          },
          properties: {
            hiddenByUser: false,
            pixelSize: 280,
          },
          fields: 'hiddenByUser,pixelSize',
        },
      },
      // 3. Cột C (Tác Giả) - index 2 đến 3: HIỆN, độ rộng 180px
      {
        updateDimensionProperties: {
          range: {
            sheetId: khosachSheetId,
            dimension: 'COLUMNS',
            startIndex: 2,
            endIndex: 3,
          },
          properties: {
            hiddenByUser: false,
            pixelSize: 180,
          },
          fields: 'hiddenByUser,pixelSize',
        },
      },
      // 4. Cột D (Thể Loại) - index 3 đến 4: HIỆN, độ rộng 150px
      {
        updateDimensionProperties: {
          range: {
            sheetId: khosachSheetId,
            dimension: 'COLUMNS',
            startIndex: 3,
            endIndex: 4,
          },
          properties: {
            hiddenByUser: false,
            pixelSize: 150,
          },
          fields: 'hiddenByUser,pixelSize',
        },
      },
      // 5. Cột E (Nhà Xuất Bản) - index 4 đến 5: HIỆN, độ rộng 170px
      {
        updateDimensionProperties: {
          range: {
            sheetId: khosachSheetId,
            dimension: 'COLUMNS',
            startIndex: 4,
            endIndex: 5,
          },
          properties: {
            hiddenByUser: false,
            pixelSize: 170,
          },
          fields: 'hiddenByUser,pixelSize',
        },
      },
      // 6. Ẩn các cột kỹ thuật từ F trở đi (Ngày Cập Nhật, Đã AI...) - index 5 đến safeEndIndex
      {
        updateDimensionProperties: {
          range: {
            sheetId: khosachSheetId,
            dimension: 'COLUMNS',
            startIndex: 5,
            endIndex: safeEndIndex,
          },
          properties: {
            hiddenByUser: true,
          },
          fields: 'hiddenByUser',
        },
      },
      // 7. Cố định hàng 1 (Freeze row 1)
      {
        updateSheetProperties: {
          properties: {
            sheetId: khosachSheetId,
            gridProperties: {
              frozenRowCount: 1,
            },
          },
          fields: 'gridProperties.frozenRowCount',
        },
      },
    ];
    if (totalCols < 11) {
      requests.unshift({
        updateSheetProperties: {
          properties: {
            sheetId: khosachSheetId,
            gridProperties: { columnCount: 11 },
          },
          fields: 'gridProperties.columnCount',
        },
      });
    }

    // Định dạng màu nền và chữ đậm cho hàng tiêu đề 4 cột hiển thị (B1:E1)
    requests.push({
      repeatCell: {
        range: {
          sheetId: khosachSheetId,
          startRowIndex: 0,
          endRowIndex: 1,
          startColumnIndex: 1,
          endColumnIndex: 5,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: { red: 0.93, green: 0.96, blue: 0.99 },
            textFormat: {
              bold: true,
              fontSize: 10,
              foregroundColor: { red: 0.08, green: 0.22, blue: 0.4 },
            },
            horizontalAlignment: 'LEFT',
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)',
      },
    });

    // 8. Đảm bảo tab __CONFIG__ luôn ẩn an toàn
    const configSheet = sheets.find((s) => s.properties?.title === MASTER_CONFIG_SHEET_TITLE);
    if (configSheet && !configSheet.properties?.hidden) {
      requests.push({
        updateSheetProperties: {
          properties: {
            sheetId: configSheet.properties.sheetId,
            hidden: true,
          },
          fields: 'hidden',
        },
      });
    }

    const batchResp = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ requests }),
    });

    if (batchResp.ok) {
      log.info(`[DriveSync] Đã tối ưu hiển thị Google Sheet (${spreadsheetId}): Ẩn cột A & F:H, chỉ hiện 4 cột Tên sách, Tác giả, Thể loại, NXB.`);
      sheetOptimizationDone.add(spreadsheetId);
      recordNetworkActivity();
      try {
        const storageKey = `sheet_columns_optimized_v3_${spreadsheetId}`;
        localStorage.setItem(storageKey, String(Date.now()));
        sessionStorage.setItem(storageKey, 'true');
      } catch {}
      return true;
    } else {
      const errText = await batchResp.text().catch(() => '');
      log.warn(`[DriveSync] Không thể cập nhật ẩn cột trên Google Sheet: ${errText}`);
      return false;
    }
  } catch (err) {
    log.warn('[DriveSync] applySheetColumnVisibility gặp lỗi:', err);
    return false;
  } finally {
    sheetOptimizationInFlight.delete(spreadsheetId);
  }
};

  const taskPromise = runTask();
  sheetOptimizationInFlight.set(spreadsheetId, taskPromise);
  return taskPromise;
}

/**
 * 2. Đọc toàn bộ danh sách sách từ Google Sheet
 * Hỗ trợ nhận diện linh hoạt khi người dùng thêm sách trực tiếp trên app Google Drive / Google Sheets:
 * - Tự động nhận diện chỉ số các cột theo tiêu đề (Tên sách, Tác giả, Thể loại, NXB)
 * - Tự động sinh ID ổn định nếu cột ID đang bị ẩn hoặc để trống
 * - Khởi tạo giá trị mặc định chuẩn nếu thiếu thông tin
 */
export async function fetchBooksFromGoogleSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<BookRecord[]> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${KHOSACH_SHEET_TITLE}!A:K`;

  const resp = await fetch(url, {
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!resp.ok) {
    const errJson = await resp.json().catch(() => ({}));
    throw new Error(errJson?.error?.message || `Không thể tải dữ liệu từ Google Sheet (${resp.status})`);
  }

  const data = await resp.json();
  const rows: any[][] = data.values || [];
  if (rows.length <= 1) {
    log.info(`[DriveSync] Tab "${KHOSACH_SHEET_TITLE}" trả về ${rows.length} hàng thô; không có sách để phân tích.`);
    return [];
  }

  // Tự động định dạng và ẩn các cột kỹ thuật theo cấu hình mặc định cho mọi file làm việc
  applySheetColumnVisibility(accessToken, spreadsheetId).catch(() => {});

  // Nhận diện động các cột theo tiêu đề hàng 1
  const headerRow = (rows[0] || []).map((h: any) => String(h || '').trim().toLowerCase());
  let idIdx = headerRow.findIndex((h) => h === 'id' || h === 'mã sách' || h === 'ma sach');
  let titleIdx = headerRow.findIndex((h) => h === 'tên sách' || h === 'ten sach' || h === 'title');
  let authorIdx = headerRow.findIndex((h) => h === 'tác giả' || h === 'tac gia' || h === 'author');
  let catIdx = headerRow.findIndex((h) => h === 'thể loại' || h === 'the loai' || h === 'category');
  let pubIdx = headerRow.findIndex((h) => h === 'nhà xuất bản' || h === 'nha xuat ban' || h === 'nxb' || h === 'publisher');
  const createdIdx = headerRow.findIndex(
    (h) => h === 'ngày tạo' || h === 'ngay tao' || h === 'created_at' || h === 'created at' || h === 'created'
  );
  let dateIdx = headerRow.findIndex(
    (h) =>
      h !== 'ngày tạo' &&
      h !== 'ngay tao' &&
      h !== 'created_at' &&
      h !== 'created at' &&
      h !== 'created' &&
      (h.includes('ngày') || h.includes('ngay') || h.includes('date') || h.includes('updated'))
  );
  let aiIdx = headerRow.findIndex((h) => h.includes('ai'));
  let coverIdx = headerRow.findIndex((h) => h.includes('bìa') || h.includes('bia') || h.includes('cover') || h.includes('image') || h.includes('url'));
  let summaryIdx = headerRow.findIndex((h) => h.includes('tóm') || h.includes('tom') || h.includes('summary') || h.includes('mô tả') || h.includes('giới thiệu'));
  const normalizedFieldsIdx = headerRow.findIndex((h) => h === 'trường đã ai' || h === 'ai normalized fields');

  // Chỉ số chuẩn mặc định nếu hàng tiêu đề không khớp
  if (titleIdx === -1) titleIdx = 1;
  if (authorIdx === -1) authorIdx = 2;
  if (catIdx === -1) catIdx = 3;
  if (pubIdx === -1) pubIdx = 4;
  if (dateIdx === -1) dateIdx = 5;
  if (aiIdx === -1) aiIdx = 6;
  if (coverIdx === -1) coverIdx = 7;
  if (summaryIdx === -1) summaryIdx = 8;
  if (idIdx === -1) idIdx = 0;

  const books: BookRecord[] = [];
  const nonEmptyDataRows = rows.slice(1).filter((row) =>
    Array.isArray(row) && row.some((value) => String(value ?? '').trim() !== ''),
  );
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;

    let title = String(row[titleIdx] || '').trim();
    // Fallback: nếu cột title trống nhưng cột 0 có nội dung và không phải chữ ID (phòng trường hợp người dùng nhập từ cột A)
    if (!title && titleIdx !== 0 && row[0] && String(row[0]).trim().toLowerCase() !== 'id') {
      title = String(row[0]).trim();
    }
    if (!title || title.toLowerCase() === 'tên sách' || title.toLowerCase() === 'title') continue;

    const rawId = idIdx >= 0 ? String(row[idIdx] || '').trim() : '';
    const author = authorIdx >= 0 ? String(row[authorIdx] || 'Chưa rõ').trim() : 'Chưa rõ';
    const category = sanitizeSingleCategory(catIdx >= 0 ? String(row[catIdx] || 'Chung') : 'Chung');
    const publisher = pubIdx >= 0 ? String(row[pubIdx] || '').trim() : '';

    // Sinh ID ổn định (deterministic) nếu người dùng nhập sách trực tiếp từ Google Drive mà không có ID
    const cleanTitleSlug = title
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .replace(/_+/g, '_')
      .slice(0, 24);
    const bookId = sanitizeDocId(rawId) || `sheet_row_${i}_${cleanTitleSlug || 'book'}`;

    const rawDate = dateIdx >= 0 ? String(row[dateIdx] || '').trim() : '';
    const updatedAt = rawDate ? parseVietnameseDate(rawDate) : Date.now();
    const rawCreatedDate = createdIdx >= 0 ? String(row[createdIdx] || '').trim() : String(row[9] || '').trim();
    const idTimestamp = parseCreatedTimestampFromBookId(bookId);
    const createdAt = rawCreatedDate
      ? parseVietnameseDate(rawCreatedDate)
      : idTimestamp || updatedAt;

    const rawAi = aiIdx >= 0 ? String(row[aiIdx] || '').toLowerCase().trim() : '';
    const isNormalized = rawAi === 'có' || rawAi === '1' || rawAi === 'true' || rawAi === 'yes';

    const rawCover = coverIdx >= 0 ? String(row[coverIdx] || '').trim() : '';
    const rawSummary = summaryIdx >= 0 ? String(row[summaryIdx] || '').trim() : '';
    let aiNormalizedFields: NormalizeFieldKey[] = [];
    if (normalizedFieldsIdx >= 0) {
      try {
        const parsedFields: unknown = JSON.parse(String(row[normalizedFieldsIdx] || '[]'));
        if (Array.isArray(parsedFields)) {
          aiNormalizedFields = Array.from(new Set(parsedFields.filter(
            (field): field is NormalizeFieldKey =>
              typeof field === 'string' && NORMALIZE_FIELD_KEYS.includes(field as NormalizeFieldKey),
          )));
        }
      } catch {
        aiNormalizedFields = [];
      }
    }

    const bookItem: BookRecord = {
      id: bookId,
      title,
      author: author || 'Chưa rõ',
      category: category || 'Chung',
      publisher,
      is_ai_normalized: isNormalized,
      ...(aiNormalizedFields.length > 0 ? { ai_normalized_fields: aiNormalizedFields } : {}),
      ...(rawCover ? { cover_url: rawCover } : {}),
      ...(rawSummary ? { summary: rawSummary } : {}),
      created_at: createdAt,
      updated_at: updatedAt,
    };

    // Đánh dấu cờ nội bộ nếu sách được nhập từ Google Drive thiếu ID hoặc thiếu Ngày Tạo để tự bổ sung lên Sheet
    if (!rawId) {
      (bookItem as any)._isMissingSheetId = true;
    }
    if (!rawCreatedDate) {
      (bookItem as any)._isMissingCreatedAt = true;
    }

    books.push(bookItem);
  }

  log.info(
    `[DriveSync] Tab "${KHOSACH_SHEET_TITLE}" trả về ${rows.length} hàng thô, phân tích được ${books.length} sách.`,
  );
  if (books.length < nonEmptyDataRows.length) {
    log.error(
      `[DriveSync] Bảo vệ dữ liệu: ${nonEmptyDataRows.length - books.length} hàng có dữ liệu chưa được nhận diện thành sách.`,
    );
    throw new Error(
      'Không thể nhận diện đầy đủ các hàng sách trên Google Drive. Đã hủy đồng bộ để tránh ghi đè hoặc xóa dữ liệu.',
    );
  }
  if (books.length === 0) {
    log.warn(`[DriveSync] Không nhận diện được tên sách từ hàng tiêu đề: ${JSON.stringify(headerRow)}.`);
  }
  return books;
}

/**
 * 3. Ghi đè toàn bộ danh sách sách đã làm sạch lên Google Sheet
 */
export async function saveBooksToGoogleSheet(
  accessToken: string,
  spreadsheetId: string,
  books: BookRecord[],
  options: { allowEmpty?: boolean } = {},
): Promise<void> {
  if (books.length === 0 && !options.allowEmpty) {
    throw new Error('Từ chối ghi danh sách sách rỗng lên Google Drive khi chưa có thao tác xóa tường minh.');
  }

  clearSyncCaches(spreadsheetId);
  // Cột K lưu danh sách trường AI đã hoàn tất; các cột kỹ thuật từ F trở đi được ẩn.
  const rows = [
    ['ID', 'Tên Sách', 'Tác Giả', 'Thể Loại', 'Nhà Xuất Bản', 'Ngày Cập Nhật', 'Đã AI', 'Ảnh Bìa', 'Tóm Tắt', 'Ngày Tạo', 'Trường đã AI'],
    ...books.map((b) => {
      const safeCover = b.cover_url && b.cover_url.length <= 45000 ? b.cover_url.trim() : '';
      const safeSummary = b.summary && b.summary.length <= 45000 ? b.summary.trim() : '';
      const createdTs = b.created_at || parseCreatedTimestampFromBookId(b.id) || b.updated_at || Date.now();
      const updatedTs = b.updated_at || createdTs;
      return [
        b.id || '',
        b.title || '',
        b.author || 'Chưa rõ',
        b.category || 'Chung',
        b.publisher || '',
        formatVietnameseDate(updatedTs),
        b.is_ai_normalized ? 'Có' : 'Chưa',
        safeCover,
        safeSummary,
        formatVietnameseDateWithMs(createdTs),
        JSON.stringify(b.ai_normalized_fields || []),
      ];
    }),
  ];

  // 1. Đảm bảo các tab (Khosach và __CONFIG__) tồn tại và được định dạng chuẩn
  await ensureSpreadsheetTabs(accessToken, spreadsheetId, '').catch((err) => {
    log.warn('[DriveSync] ensureSpreadsheetTabs trước khi lưu gặp cảnh báo:', err);
  });

  // 2. Ghi dữ liệu mới trước; chỉ dọn các hàng cũ phía sau khi bước này thành công.
  const batchUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`;
  const writeResp = await fetch(batchUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      valueInputOption: 'USER_ENTERED',
      data: [
        {
          range: `${KHOSACH_SHEET_TITLE}!A1:K${rows.length}`,
          majorDimension: 'ROWS',
          values: rows,
        },
      ],
    }),
  });

  if (!writeResp.ok) {
    const errJson = await writeResp.json().catch(() => ({}));
    if (writeResp.status === 403) {
      throw new Error('READ_ONLY_SCOPE_OR_PERMISSION');
    }
    log.error(`[DriveSync] Lỗi lưu sách lên Google Sheet (${writeResp.status}):`, errJson);
    throw new Error(errJson?.error?.message || `Không thể lưu sách lên Google Sheet (${writeResp.status})`);
  }

  const clearTailResp = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${KHOSACH_SHEET_TITLE}!A${rows.length + 1}:K`)}:clear`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    },
  );
  if (!clearTailResp.ok) {
    const errJson = await clearTailResp.json().catch(() => ({}));
    throw new Error(errJson?.error?.message || 'Đã ghi sách mới nhưng không thể dọn các hàng cũ dư trên Google Drive.');
  }

  // Tự động kiểm tra và đảm bảo các cột hiển thị được tối ưu
  try {
    if (!hasSheetColumnsOptimizedCache(spreadsheetId)) {
      applySheetColumnVisibility(accessToken, spreadsheetId).catch(() => {});
    }
  } catch {}

  log.info(`[DriveSync] Đã lưu thành công ${books.length} cuốn sách lên tab "${KHOSACH_SHEET_TITLE}"`);
}

/**
 * 4. Đọc danh sách thành viên gia đình từ Tab "__CONFIG__" (hoặc fallback Config)
 */
export async function fetchFamilyMembers(
  accessToken: string,
  spreadsheetId: string,
  bypassCache: boolean = false
): Promise<FamilyMember[]> {
  try {
    const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId, bypassCache);
    if (state?.members && state.members.length > 0) {
      return state.members;
    }

    // Fallback: Đọc từ tab Config cũ nếu chưa có __CONFIG__
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/Config!A:C`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!resp.ok) return [];

    const data = await resp.json();
    const rows: any[][] = data.values || [];
    if (rows.length <= 1) return [];

    const members: FamilyMember[] = [];
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || !row[0]) continue;
      const email = String(row[0]).trim().toLowerCase();
      const roleRaw = String(row[1] || 'Viewer').trim();
      const role = (roleRaw === 'Owner' || roleRaw === 'Editor') ? roleRaw : 'Viewer';
      const addedAt = row[2] ? String(row[2]) : new Date().toISOString();

      if (email.includes('@')) {
        members.push({ email, role, addedAt });
      }
    }
    return members;
  } catch (err) {
    log.warn('[DriveSync] Không đọc được danh sách thành viên:', err);
    return [];
  }
}

/**
 * 5. Thêm thành viên gia đình & Cấp quyền truy cập Google Drive trực tiếp (Idempotent & Robust)
 */
export async function addFamilyMember(
  accessToken: string,
  spreadsheetId: string,
  email: string,
  role: 'Editor' | 'Viewer'
): Promise<FamilyMember[]> {
  let cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) {
    throw new Error('Vui lòng nhập email hoặc username.');
  }
  if (!cleanEmail.includes('@')) {
    cleanEmail = `${cleanEmail}@gmail.com`;
  }

  // 1. Cấp quyền hoặc cập nhật quyền trên Google Drive API
  const driveRole = role === 'Editor' ? 'writer' : 'reader';

  // Kiểm tra quyền hiện có trước để tránh lỗi 400/409 duplicate permission và hỗ trợ cập nhật vai trò nếu đã có quyền
  let existingPermId: string | null = null;
  try {
    const listResp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions?fields=permissions(id,emailAddress,role,type)&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (listResp.ok) {
      const pData = await listResp.json();
      const matched = (pData.permissions || []).find(
        (p: any) => (p.emailAddress || '').trim().toLowerCase() === cleanEmail
      );
      if (matched && matched.id) {
        existingPermId = matched.id;
      }
    }
  } catch (checkErr) {
    log.warn('[DriveSync] Không thể kiểm tra danh sách permission trước đó:', checkErr);
  }

  if (existingPermId) {
    // Đã tồn tại quyền -> Cập nhật vai trò (PATCH)
    const patchUrl = `https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions/${existingPermId}?supportsAllDrives=true`;
    const patchResp = await fetch(patchUrl, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ role: driveRole }),
    });
    if (!patchResp.ok) {
      const errJson = await patchResp.json().catch(() => ({}));
      throw new Error(errJson?.error?.message || `Lỗi cập nhật quyền Google Drive cho ${cleanEmail}`);
    }
    log.info(`[DriveSync] Đã cập nhật quyền Drive hiện có của ${cleanEmail} thành ${driveRole}`);
  } else {
    // Chưa có quyền -> Tạo mới (POST)
    const permissionUrl = `https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions?supportsAllDrives=true&sendNotificationEmail=false`;
    const permPayload = {
      role: driveRole,
      type: 'user',
      emailAddress: cleanEmail,
    };

    const permResp = await fetch(permissionUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(permPayload),
    });

    if (!permResp.ok) {
      const errJson = await permResp.json().catch(() => ({}));
      const errMsg = errJson?.error?.message || '';
      // Nếu Google Drive báo lỗi duplicate permission (400/409 hoặc đã tồn tại)
      if (
        permResp.status === 409 ||
        errMsg.toLowerCase().includes('already') ||
        errMsg.toLowerCase().includes('duplicate')
      ) {
        log.info(`[DriveSync] Người dùng ${cleanEmail} đã có quyền sẵn trên Drive.`);
      } else {
        throw new Error(errMsg || `Lỗi cấp quyền Google Drive cho ${cleanEmail}`);
      }
    } else {
      log.info(`[DriveSync] Đã cấp mới quyền Google Drive (${driveRole}) cho ${cleanEmail}`);
    }
  }

  // 2. Ghi nhận thành viên vào Tab __CONFIG__
  clearSyncCaches(spreadsheetId);
  const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId, true);
  const existingMembers = (state?.members && state.members.length > 0)
    ? state.members
    : await fetchFamilyMembers(accessToken, spreadsheetId, true);
  const prevMember = existingMembers.find((m) => m.email.toLowerCase() === cleanEmail);
  const updatedMembers = existingMembers.filter((m) => m.email.toLowerCase() !== cleanEmail);
  const newMemberItem: FamilyMember = {
    ...(prevMember || {}),
    email: cleanEmail,
    role,
    addedAt: prevMember?.addedAt || new Date().toISOString(),
  };
  updatedMembers.push(newMemberItem);

  const saveSuccess = await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
    ...(state?.metadata || { activeFileId: spreadsheetId, adminEmail: cleanEmail }),
    members: updatedMembers,
    updatedAt: new Date().toISOString(),
  });

  if (!saveSuccess) {
    throw new Error('Đã cấp quyền Drive nhưng không thể lưu danh sách thành viên vào Google Sheet.');
  }

  clearSyncCaches(spreadsheetId);
  return updatedMembers;
}

export async function revokeFilePermission(
  accessToken: string,
  fileId: string,
  userEmail: string
): Promise<boolean> {
  const cleanEmail = userEmail.trim().toLowerCase();
  if (!accessToken || !fileId || !cleanEmail) return false;

  const listResponse = await fetch(
    `https://www.googleapis.com/drive/v3/files/${fileId}/permissions?fields=permissions(id,emailAddress,type)&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!listResponse.ok) return false;

  const data = await listResponse.json();
  const permission = (data.permissions || []).find(
    (item: { emailAddress?: string; type?: string }) =>
      item.type === 'user' && item.emailAddress?.trim().toLowerCase() === cleanEmail
  );
  if (!permission?.id) return true;

  const deleteResponse = await fetch(
    `https://www.googleapis.com/drive/v3/files/${fileId}/permissions/${permission.id}?supportsAllDrives=true`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );
  return deleteResponse.ok || deleteResponse.status === 204;
}

/**
 * 6. Cập nhật quyền của thành viên gia đình (Editor / Viewer)
 */
export async function updateFamilyMemberRole(
  accessToken: string,
  spreadsheetId: string,
  email: string,
  newRole: 'Editor' | 'Viewer'
): Promise<void> {
  const cleanEmail = email.trim().toLowerCase();
  const driveRole = newRole === 'Editor' ? 'writer' : 'reader';

  // 1. Cập nhật quyền trên Google Drive API
  try {
    const permListResp = await fetch(
      `https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions?fields=permissions(id,emailAddress,role)`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (permListResp.ok) {
      const pData = await permListResp.json();
      const permItem = (pData.permissions || []).find(
        (p: any) => (p.emailAddress || '').toLowerCase() === cleanEmail
      );
      if (permItem && permItem.id) {
        await fetch(`https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions/${permItem.id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ role: driveRole }),
        });
      } else {
        await fetch(`https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions?sendNotificationEmail=false`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            role: driveRole,
            type: 'user',
            emailAddress: cleanEmail,
          }),
        });
      }
    }
  } catch (err) {
    log.warn('[DriveSync] Cập nhật permission trên Drive:', err);
  }

  // 2. Cập nhật Tab __CONFIG__ trong Google Sheet
  const existing = await fetchFamilyMembers(accessToken, spreadsheetId);
  const updatedMembers = existing.map((m) => {
    if (m.email.toLowerCase() === cleanEmail) {
      return { ...m, role: newRole };
    }
    return m;
  });

  if (!updatedMembers.some((m) => m.email.toLowerCase() === cleanEmail)) {
    updatedMembers.push({
      email: cleanEmail,
      role: newRole,
      addedAt: new Date().toISOString(),
    });
  }

  const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
  await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
    ...(state?.metadata || { activeFileId: spreadsheetId, adminEmail: cleanEmail }),
    members: updatedMembers,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * 7. Xóa thành viên khỏi gia đình (Bảo vệ tuyệt đối danh sách thành viên còn lại)
 */
export async function removeFamilyMember(
  accessToken: string,
  spreadsheetId: string,
  email: string,
  requestingAdminEmail?: string
): Promise<void> {
  const cleanEmail = email.trim().toLowerCase();

  // 1. Đọc danh sách & metadata hiện tại trước, xác thực chỉ Admin mới có quyền xóa thành viên
  const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
  const existing = (state?.members && state.members.length > 0)
    ? state.members
    : await fetchFamilyMembers(accessToken, spreadsheetId);

  const ownerFromMembers = existing.find((m) => m.role === 'Owner')?.email?.trim().toLowerCase();
  const configuredAdmin = (state?.metadata?.adminEmail || ownerFromMembers || '').trim().toLowerCase();
  const requester = (requestingAdminEmail || '').trim().toLowerCase();
  if (requester && configuredAdmin && requester !== configuredAdmin) {
    throw new Error('Chỉ Quản trị viên (Admin) mới có quyền xóa thành viên và thu hồi truy cập.');
  }

  // 2. Xóa permission trên Drive API
  try {
    const permListResp = await fetch(`https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions?fields=permissions(id,emailAddress,role)`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (permListResp.ok) {
      const pData = await permListResp.json();
      const permItem = (pData.permissions || []).find((p: any) => (p.emailAddress || '').toLowerCase() === cleanEmail);
      if (permItem && permItem.id) {
        await fetch(`https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions/${permItem.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      }
    }
  } catch (err) {
    log.warn('[DriveSync] Xóa permission trên Drive:', err);
  }

  // 3. Cập nhật lại Tab __CONFIG__ với danh sách còn lại
  const remaining = existing.filter((m) => m.email.toLowerCase() !== cleanEmail);

  await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
    ...(state?.metadata || { activeFileId: spreadsheetId, adminEmail: cleanEmail }),
    members: remaining,
    updatedAt: new Date().toISOString(),
  });

  // 4. Dọn dẹp bản ghi chuyển tiếp trên Firestore cho thành viên vừa bị Admin gỡ
  removeAssignedFileForMember(cleanEmail).catch(() => {});
}

/**
 * 7b. Lưu hoặc cập nhật Gemini API Key của thành viên (Admin hoặc Editor) vào Google Sheet Config
 * Đồng bộ sang mọi thiết bị hoặc phiên đăng nhập khác của user đó mà không cần nhập lại.
 */
export async function fetchAllSharedApiKeys(
  accessToken: string,
  spreadsheetId: string,
  excludeEmail?: string,
  bypassCache = false
): Promise<{ keys: string[]; sharedEmails: string[] }> {
  try {
    if (!accessToken || !spreadsheetId) return { keys: [], sharedEmails: [] };
    const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId, bypassCache);
    if (!state) return { keys: [], sharedEmails: [] };

    const cleanExclude = (excludeEmail || '').trim().toLowerCase();
    const sharedKeysSet = new Set<string>();
    const sharedEmailsSet = new Set<string>();
    const disabledShareEmails = new Set<string>();

    // Xác định danh sách thành viên tắt chia sẻ (shareKeys === false)
    if (Array.isArray(state.members)) {
      for (const m of state.members) {
        const em = (m.email || '').trim().toLowerCase();
        if (!em) continue;
        if (m.shareKeys === false) {
          disabledShareEmails.add(em);
          continue;
        }
        if (cleanExclude && em === cleanExclude) continue;
        const mKeys = m.apiKeys || (m.apiKey ? [m.apiKey] : []);
        if (mKeys.length > 0) {
          sharedEmailsSet.add(em);
          mKeys.forEach((k) => {
            const clean = String(k || '').trim();
            if (clean) sharedKeysSet.add(clean);
          });
        }
      }
    }

    // Kiểm tra thêm userApiKeys map, tuyệt đối bỏ qua các thành viên có shareKeys === false hoặc email cần loại trừ
    if (state.metadata.userApiKeys && typeof state.metadata.userApiKeys === 'object') {
      for (const [rawEmail, keys] of Object.entries(state.metadata.userApiKeys)) {
        const em = (rawEmail || '').trim().toLowerCase();
        if (!em || disabledShareEmails.has(em) || (cleanExclude && em === cleanExclude)) continue;
        if (Array.isArray(keys) && keys.length > 0) {
          let addedAny = false;
          keys.forEach((k) => {
            const clean = String(k || '').trim();
            if (clean) {
              sharedKeysSet.add(clean);
              addedAny = true;
            }
          });
          if (addedAny) sharedEmailsSet.add(em);
        }
      }
    }

    return { keys: Array.from(sharedKeysSet), sharedEmails: Array.from(sharedEmailsSet) };
  } catch (err) {
    log.warn('[DriveSync] fetchAllSharedApiKeys error:', err);
    return { keys: [], sharedEmails: [] };
  }
}

/**
 * 7b. Lưu hoặc cập nhật Gemini API Key của thành viên vào Google Sheet Config
 * Hỗ trợ cờ shareKeys để quyết định có đóng góp vào kho key chung của nhóm hay không.
 */
export async function saveUserApiKeyToSheetConfig(
  accessToken: string,
  spreadsheetId: string,
  userEmail: string,
  apiKeys: string[],
  shareKeys = true,
  userRole?: UserRole
): Promise<boolean> {
  const cleanEmail = (userEmail || '').trim().toLowerCase();
  if (!accessToken || !spreadsheetId || !cleanEmail || userRole === 'VIEWER') return false;

  try {
    const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId, true);
    if (!state) {
      log.warn('[DriveSync] Không đọc được trạng thái Master Sync để lưu API Key');
      return false;
    }

    const cleanKeys = Array.from(new Set((apiKeys || []).map((k) => String(k || '').trim()).filter(Boolean)));
    const existingMembers = state.members ? state.members.map((m) => ({ ...m })) : [];
    let matchedMember = existingMembers.find((m) => m.email.trim().toLowerCase() === cleanEmail);

    const nowIso = new Date().toISOString();
    if (matchedMember) {
      matchedMember.apiKeys = cleanKeys;
      matchedMember.apiKey = cleanKeys[0] || '';
      matchedMember.shareKeys = shareKeys;
      matchedMember.apiKeyUpdatedAt = nowIso;
    } else {
      const role = (userRole === 'ADMIN' || state.metadata.adminEmail?.trim().toLowerCase() === cleanEmail)
        ? 'Owner'
        : (userRole === 'EDITOR' ? 'Editor' : 'Viewer');
      matchedMember = {
        email: cleanEmail,
        role,
        addedAt: nowIso,
        apiKeys: cleanKeys,
        apiKey: cleanKeys[0] || '',
        shareKeys,
        apiKeyUpdatedAt: nowIso,
      };
      existingMembers.push(matchedMember);
    }

    const userApiKeys: Record<string, string[]> = {
      ...(state.metadata.userApiKeys || {}),
      ...(state.metadata.customSettings?.userApiKeys || {}),
    };
    if (cleanKeys.length > 0) {
      userApiKeys[cleanEmail] = cleanKeys;
    } else {
      delete userApiKeys[cleanEmail];
    }

    const cleanCustomSettings = { ...(state.metadata.customSettings || {}) };
    delete cleanCustomSettings.userApiKeys;

    const saveSuccess = await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
      ...state.metadata,
      members: existingMembers,
      userApiKeys,
      customSettings: cleanCustomSettings,
      updatedAt: nowIso,
    });

    return saveSuccess;
  } catch (err) {
    log.warn('[DriveSync] saveUserApiKeyToSheetConfig thất bại:', err);
    return false;
  }
}

/**
 * 7c. Lấy danh sách Gemini API Key đã lưu trong Google Sheet Config của một thành viên
 */
export async function fetchUserApiKeysFromSheetConfig(
  accessToken: string,
  spreadsheetId: string,
  userEmail: string
): Promise<string[]> {
  try {
    const cleanEmail = (userEmail || '').trim().toLowerCase();
    if (!accessToken || !spreadsheetId || !cleanEmail) return [];

    const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
    if (state) {
      // 1. Kiểm tra trong metadata.userApiKeys
      if (state.metadata.userApiKeys && state.metadata.userApiKeys[cleanEmail]) {
        const keys = state.metadata.userApiKeys[cleanEmail];
        if (Array.isArray(keys) && keys.length > 0) return keys;
      }

      // 2. Kiểm tra trong danh sách members
      const matched = state.members.find((m) => m.email.trim().toLowerCase() === cleanEmail);
      if (matched?.apiKeys && matched.apiKeys.length > 0) {
        return matched.apiKeys;
      }
      if (matched?.apiKey) {
        return [matched.apiKey];
      }
    }

    return [];
  } catch (err) {
    log.warn('[DriveSync] fetchUserApiKeysFromSheetConfig error:', err);
    return [];
  }
}

/**
 * 7d. Tự động đồng bộ 2 chiều API Key (tách biệt rõ Key cá nhân và Kho key chung của nhóm)
 * - Đọc trạng thái từ Sheet trước để không bao giờ ghi đè rỗng [] lên key đã lưu khi đăng nhập thiết bị mới.
 * - Lưu kho key chung của các thành viên khác vào storage riêng (gemini_shared_keys_v1) thay vì trộn vào key cá nhân.
 */
export async function syncUserApiKeyWithSheetConfig(
  accessToken: string,
  spreadsheetId: string,
  userEmail: string,
  userRole: UserRole,
  localKeys: string[],
  shareKeys?: boolean
): Promise<{
  syncedKeys: string[];
  sharedKeys: string[];
  resolvedShareKeys?: boolean;
  hasUpdatedLocal: boolean;
  hasUpdatedRemote: boolean;
  hasUpdatedShareSetting: boolean;
}> {
  const cleanEmail = (userEmail || '').trim().toLowerCase();
  const cleanLocal = Array.from(new Set((localKeys || []).map((k) => String(k || '').trim()).filter(Boolean)));
  if (!accessToken || !spreadsheetId || !cleanEmail) {
    return {
      syncedKeys: cleanLocal,
      sharedKeys: [],
      resolvedShareKeys: shareKeys,
      hasUpdatedLocal: false,
      hasUpdatedRemote: false,
      hasUpdatedShareSetting: false,
    };
  }

  const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId, true);
  if (!state) {
    return {
      syncedKeys: cleanLocal,
      sharedKeys: [],
      resolvedShareKeys: shareKeys,
      hasUpdatedLocal: false,
      hasUpdatedRemote: false,
      hasUpdatedShareSetting: false,
    };
  }

  const matchedMember = state.members.find((m) => (m.email || '').trim().toLowerCase() === cleanEmail);
  const remoteRaw =
    state.metadata.userApiKeys?.[cleanEmail] ||
    matchedMember?.apiKeys ||
    (matchedMember?.apiKey ? [matchedMember.apiKey] : []);
  const cleanRemote = Array.from(new Set((remoteRaw || []).map((k) => String(k || '').trim()).filter(Boolean)));

  let effectivePersonalKeys = cleanLocal;
  let resolvedShareKeys = shareKeys;
  let hasUpdatedLocal = false;
  let hasUpdatedRemote = false;
  let hasUpdatedShareSetting = false;

  // Thiết bị mới chưa có key cá nhân -> kéo từ Sheet về thay vì ghi đè rỗng lên Sheet
  if (cleanLocal.length === 0 && cleanRemote.length > 0) {
    effectivePersonalKeys = cleanRemote;
    saveStoredGeminiApiKeys(effectivePersonalKeys);
    hasUpdatedLocal = true;
    if (matchedMember?.shareKeys !== undefined && shareKeys === undefined) {
      resolvedShareKeys = matchedMember.shareKeys;
      hasUpdatedShareSetting = true;
    }
  } else if (shareKeys === undefined && matchedMember?.shareKeys !== undefined) {
    // Thiết bị mới chưa cấu hình cờ chia sẻ -> đồng bộ cờ từ Sheet về thay vì ghi đè false ngược lên Sheet
    resolvedShareKeys = matchedMember.shareKeys;
    hasUpdatedShareSetting = true;
  }

  if (userRole !== 'VIEWER') {
    const targetShareKeys = typeof resolvedShareKeys === 'boolean' ? resolvedShareKeys : false;
    const keysDiffer =
      effectivePersonalKeys.length !== cleanRemote.length ||
      effectivePersonalKeys.some((k, idx) => k !== cleanRemote[idx]);
    const shareFlagDiffers = matchedMember?.shareKeys !== targetShareKeys;

    if (
      !hasUpdatedLocal &&
      ((effectivePersonalKeys.length > 0 && (keysDiffer || shareFlagDiffers)) ||
        (matchedMember && shareFlagDiffers && typeof shareKeys === 'boolean'))
    ) {
      hasUpdatedRemote = await saveUserApiKeyToSheetConfig(
        accessToken,
        spreadsheetId,
        cleanEmail,
        effectivePersonalKeys,
        targetShareKeys,
        userRole
      );
    }
  }

  // Nạp kho key chia sẻ từ các thành viên khác cho mọi vai trò (bao gồm ADMIN, EDITOR và VIEWER)
  const sharedResult = await fetchAllSharedApiKeys(accessToken, spreadsheetId, cleanEmail);
  const otherSharedKeys = sharedResult.keys.filter((k) => !effectivePersonalKeys.includes(k));
  saveStoredSharedGeminiApiKeys(otherSharedKeys);

  return {
    syncedKeys: effectivePersonalKeys,
    sharedKeys: otherSharedKeys,
    resolvedShareKeys,
    hasUpdatedLocal,
    hasUpdatedRemote,
    hasUpdatedShareSetting,
  };
}

/**
 * 7d-2. Lưu cấu hình Z-Library dùng chung vào Tab __CONFIG__ (hàng 'Z-Library Config JSON').
 * Chỉ Admin hoặc Editor mới có quyền ghi lên Google Sheet. Không bao giờ lưu mật khẩu.
 */
export async function saveZLibraryConfigToSheetConfig(
  accessToken: string,
  spreadsheetId: string,
  config: SharedZLibraryConfig,
  userRole?: UserRole
): Promise<boolean> {
  if (!accessToken || !spreadsheetId || userRole === 'VIEWER') return false;

  try {
    const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId, true);
    if (!state) {
      log.warn('[DriveSync] Không đọc được trạng thái Master Sync để lưu cấu hình Z-Library');
      return false;
    }

    const nowIso = new Date().toISOString();
    const sharedConfig = toSharedZLibraryConfig({
      ...config,
      updatedAt: config.updatedAt && config.updatedAt > 0 ? config.updatedAt : Date.now(),
    });

    return await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
      ...state.metadata,
      members: state.members,
      zlibraryConfig: sharedConfig,
      updatedAt: nowIso,
    });
  } catch (err) {
    log.warn('[DriveSync] saveZLibraryConfigToSheetConfig thất bại:', err);
    return false;
  }
}

/**
 * 7d-3. Đồng bộ 2 chiều cấu hình Z-Library qua Tab __CONFIG__ cho cả gia đình dùng chung.
 * - So sánh updatedAt để thiết bị mới hoặc cũ hơn tự động kéo cấu hình mới nhất từ Sheet về.
 * - Chỉ ADMIN/EDITOR mới đẩy thay đổi cục bộ lên Sheet; VIEWER chỉ nhận cấu hình.
 */
export async function syncZLibraryConfigWithSheetConfig(
  accessToken: string,
  spreadsheetId: string,
  userRole?: UserRole,
  localConfigOverride?: SharedZLibraryConfig
): Promise<{
  syncedConfig: SharedZLibraryConfig;
  hasUpdatedLocal: boolean;
  hasUpdatedRemote: boolean;
}> {
  const localCurrent = loadZLibraryConfig();
  const localShared = toSharedZLibraryConfig(localConfigOverride || localCurrent);
  if (!accessToken || !spreadsheetId) {
    return { syncedConfig: localShared, hasUpdatedLocal: false, hasUpdatedRemote: false };
  }

  try {
    const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId, true);
    if (!state) {
      return { syncedConfig: localShared, hasUpdatedLocal: false, hasUpdatedRemote: false };
    }

    const remoteShared = state.metadata.zlibraryConfig
      ? toSharedZLibraryConfig(state.metadata.zlibraryConfig)
      : null;
    const localUpdatedAt = localShared.updatedAt || 0;
    const remoteUpdatedAt = remoteShared?.updatedAt || 0;
    const localHasSession = Boolean(localShared.remixUserId && localShared.remixUserKey);
    const remoteHasSession = Boolean(remoteShared?.remixUserId && remoteShared?.remixUserKey);
    const canWrite = userRole !== 'VIEWER';

    // Nếu trên Sheet chưa có cấu hình Z-Library
    if (!remoteShared) {
      if (canWrite && (localHasSession || localShared.enabled || localUpdatedAt > 0)) {
        const payload: SharedZLibraryConfig = {
          ...localShared,
          updatedAt: localUpdatedAt > 0 ? localUpdatedAt : Date.now(),
        };
        const ok = await saveZLibraryConfigToSheetConfig(accessToken, spreadsheetId, payload, userRole);
        if (ok && localUpdatedAt === 0) {
          saveZLibraryConfig({ ...localCurrent, ...payload });
        }
        return { syncedConfig: payload, hasUpdatedLocal: false, hasUpdatedRemote: ok };
      }
      return { syncedConfig: localShared, hasUpdatedLocal: false, hasUpdatedRemote: false };
    }

    const localAccountsCount = localShared.accounts?.length ?? (localHasSession ? 1 : 0);
    const remoteAccountsCount = remoteShared?.accounts?.length ?? (remoteHasSession ? 1 : 0);

    // Remote mới hơn -> kéo về local (giữ quota cục bộ theo từng tài khoản)
    const shouldPullRemote =
      remoteUpdatedAt > localUpdatedAt ||
      (remoteUpdatedAt === localUpdatedAt && !localHasSession && remoteHasSession) ||
      (remoteUpdatedAt === localUpdatedAt && remoteAccountsCount > localAccountsCount) ||
      (remoteUpdatedAt === localUpdatedAt && !localShared.enabled && remoteShared.enabled);

    if (shouldPullRemote) {
      const localQuotaById = new Map(
        (localCurrent.accounts || []).map((acc) => [acc.remixUserId, acc]),
      );
      const mergedAccounts = remoteShared.accounts?.map((acc) => {
        const localAcc = localQuotaById.get(acc.remixUserId);
        return {
          ...acc,
          quotaUsed: localAcc?.quotaUsed ?? (acc.remixUserId === localCurrent.remixUserId ? localCurrent.quotaUsed ?? null : null),
          quotaLimit: localAcc?.quotaLimit ?? (acc.remixUserId === localCurrent.remixUserId ? localCurrent.quotaLimit ?? null : null),
          quotaRemaining: localAcc?.quotaRemaining ?? (acc.remixUserId === localCurrent.remixUserId ? localCurrent.quotaRemaining ?? null : null),
          quotaCheckedAt: localAcc?.quotaCheckedAt ?? (acc.remixUserId === localCurrent.remixUserId ? localCurrent.quotaCheckedAt : undefined),
          ...(localAcc?.quotaExhaustedDate ? { quotaExhaustedDate: localAcc.quotaExhaustedDate } : {}),
        };
      });
      const localActiveQuota = localQuotaById.get(remoteShared.remixUserId);
      const mergedLocal = saveZLibraryConfig({
        ...localCurrent,
        enabled: remoteShared.enabled,
        mirrorUrl: remoteShared.mirrorUrl,
        remixUserId: remoteShared.remixUserId,
        remixUserKey: remoteShared.remixUserKey,
        email: remoteShared.email,
        preferVietnamese: remoteShared.preferVietnamese !== false,
        updatedAt: remoteUpdatedAt,
        quotaUsed: localActiveQuota?.quotaUsed ?? (remoteShared.remixUserId === localCurrent.remixUserId ? localCurrent.quotaUsed ?? null : null),
        quotaLimit: localActiveQuota?.quotaLimit ?? (remoteShared.remixUserId === localCurrent.remixUserId ? localCurrent.quotaLimit ?? null : null),
        quotaRemaining: localActiveQuota?.quotaRemaining ?? (remoteShared.remixUserId === localCurrent.remixUserId ? localCurrent.quotaRemaining ?? null : null),
        quotaCheckedAt: localActiveQuota?.quotaCheckedAt ?? (remoteShared.remixUserId === localCurrent.remixUserId ? localCurrent.quotaCheckedAt : undefined),
        accounts: mergedAccounts ?? (remoteHasSession ? [{
          id: remoteShared.remixUserId,
          remixUserId: remoteShared.remixUserId,
          remixUserKey: remoteShared.remixUserKey,
          email: remoteShared.email,
          quotaUsed: localActiveQuota?.quotaUsed ?? null,
          quotaLimit: localActiveQuota?.quotaLimit ?? null,
          quotaRemaining: localActiveQuota?.quotaRemaining ?? null,
          quotaCheckedAt: localActiveQuota?.quotaCheckedAt,
          ...(localActiveQuota?.quotaExhaustedDate ? { quotaExhaustedDate: localActiveQuota.quotaExhaustedDate } : {}),
        }] : []),
      });
      return {
        syncedConfig: toSharedZLibraryConfig(mergedLocal),
        hasUpdatedLocal: true,
        hasUpdatedRemote: false,
      };
    }

    // Local mới hơn (hoặc local có session/nhiều tài khoản hơn remote) -> đẩy lên Sheet nếu có quyền ghi
    const shouldPushLocal =
      canWrite &&
      (localUpdatedAt > remoteUpdatedAt ||
        (localUpdatedAt === remoteUpdatedAt && localHasSession && !remoteHasSession) ||
        (localUpdatedAt === remoteUpdatedAt && localAccountsCount > remoteAccountsCount));

    if (shouldPushLocal) {
      const payload: SharedZLibraryConfig = {
        ...localShared,
        updatedAt: localUpdatedAt > 0 ? localUpdatedAt : Date.now(),
      };
      const ok = await saveZLibraryConfigToSheetConfig(accessToken, spreadsheetId, payload, userRole);
      return { syncedConfig: payload, hasUpdatedLocal: false, hasUpdatedRemote: ok };
    }

    return { syncedConfig: localShared, hasUpdatedLocal: false, hasUpdatedRemote: false };
  } catch (err) {
    log.warn('[DriveSync] syncZLibraryConfigWithSheetConfig thất bại:', err);
    return { syncedConfig: localShared, hasUpdatedLocal: false, hasUpdatedRemote: false };
  }
}

/**
 * 7e. Lưu danh sách thể loại chung của Workspace vào Tab __CONFIG__ (Custom Settings.categoriesList)
 * Chỉ Admin hoặc Editor mới có quyền ghi lên Google Sheet.
 */
export async function saveCategoriesListToSheetConfig(
  accessToken: string,
  spreadsheetId: string,
  categoriesList: string[],
  userRole?: UserRole
): Promise<boolean> {
  if (!accessToken || !spreadsheetId || userRole === 'VIEWER') return false;

  const cleanCategories = Array.from(
    new Set((categoriesList || []).map((c) => String(c || '').trim()).filter(Boolean))
  );
  if (cleanCategories.length === 0) return false;

  try {
    const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
    if (!state) return false;

    const nowIso = new Date().toISOString();
    const nextCustomSettings = {
      ...(state.metadata.customSettings || {}),
      categoriesList: cleanCategories,
      categoriesUpdatedAt: nowIso,
    };

    const saveSuccess = await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
      ...state.metadata,
      members: state.members,
      customSettings: nextCustomSettings,
      updatedAt: nowIso,
    });

    if (saveSuccess) {
      log.info(`[DriveSync] Đã lưu ${cleanCategories.length} thể loại vào Tab __CONFIG__ trên Google Sheet.`);
    }
    return saveSuccess;
  } catch (err) {
    log.warn('[DriveSync] saveCategoriesListToSheetConfig thất bại:', err);
    return false;
  }
}

/**
 * 7f. Đồng bộ 2 chiều danh sách thể loại giữa LocalStorage và Tab __CONFIG__ của Google Sheet
 * Đảm bảo Admin hoặc Editor đăng nhập trên máy cũ hay máy mới đều nhận đủ danh sách thể loại đã thêm.
 */
export async function syncCategoriesListWithSheetConfig(
  accessToken: string,
  spreadsheetId: string,
  localCategories: string[],
  defaultCategories: string[],
  books: BookRecord[],
  userRole?: UserRole
): Promise<{
  syncedCategories: string[];
  hasUpdatedLocal: boolean;
  hasUpdatedRemote: boolean;
}> {
  const cleanLocal = Array.from(
    new Set((localCategories || []).map((c) => String(c || '').trim()).filter(Boolean))
  );

  if (!accessToken || !spreadsheetId) {
    return { syncedCategories: cleanLocal, hasUpdatedLocal: false, hasUpdatedRemote: false };
  }

  try {
    const state = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
    const remoteRaw = state?.metadata?.customSettings?.categoriesList;
    const cleanRemote = Array.isArray(remoteRaw)
      ? Array.from(new Set(remoteRaw.map((c: any) => String(c || '').trim()).filter(Boolean)))
      : [];

    const defaultSet = new Set(defaultCategories);
    const localCustom = cleanLocal.filter((c) => !defaultSet.has(c));
    const remoteCustom = cleanRemote.filter((c) => !defaultSet.has(c));
    const canWriteRemote = userRole === 'ADMIN' || userRole === 'EDITOR';

    // Trường hợp 1: Remote chưa lưu danh sách thể loại -> nếu local có thể loại tùy biến thì đẩy lên
    if (cleanRemote.length === 0) {
      if (localCustom.length > 0 && canWriteRemote) {
        const pushed = await saveCategoriesListToSheetConfig(accessToken, spreadsheetId, cleanLocal, userRole);
        return { syncedCategories: cleanLocal, hasUpdatedLocal: false, hasUpdatedRemote: pushed };
      }
      return { syncedCategories: cleanLocal, hasUpdatedLocal: false, hasUpdatedRemote: false };
    }

    // Trường hợp 2: Remote đã có danh sách và local chưa có thể loại tùy biến nào -> dùng trực tiếp danh sách từ Remote
    if (localCustom.length === 0) {
      const differsFromLocal =
        cleanRemote.length !== cleanLocal.length ||
        cleanRemote.some((c, idx) => c !== cleanLocal[idx]);
      return {
        syncedCategories: cleanRemote,
        hasUpdatedLocal: differsFromLocal,
        hasUpdatedRemote: false,
      };
    }

    // Trường hợp 3: Cả 2 bên đều có thể loại tùy biến -> gộp không trùng khớp và cập nhật 2 bên nếu có mục mới
    let merged = [...cleanRemote];
    let addedLocalToRemote = false;

    for (const customCat of localCustom) {
      const matched = findClosestExistingCategory(customCat, merged);
      if (!matched) {
        merged = insertCategoryIntoList(merged, customCat, books, defaultCategories);
        addedLocalToRemote = true;
      }
    }

    const differsFromLocal =
      merged.length !== cleanLocal.length ||
      merged.some((c, idx) => c !== cleanLocal[idx]);

    let hasUpdatedRemote = false;
    if ((addedLocalToRemote || remoteCustom.length < localCustom.length) && canWriteRemote) {
      hasUpdatedRemote = await saveCategoriesListToSheetConfig(accessToken, spreadsheetId, merged, userRole);
    }

    return {
      syncedCategories: merged,
      hasUpdatedLocal: differsFromLocal,
      hasUpdatedRemote,
    };
  } catch (err) {
    log.warn('[DriveSync] syncCategoriesListWithSheetConfig lỗi:', err);
    return { syncedCategories: cleanLocal, hasUpdatedLocal: false, hasUpdatedRemote: false };
  }
}

/**
 * 7. Thuật toán Đồng Bộ 2 Chiều: Google Drive là Master Database tuyệt đối
 * - Dữ liệu trên Google Drive luôn là Single Source of Truth (Sở hữu tối cao).
 * - Mọi thiết bị local sẽ cập nhật trùng khớp tuyệt đối với Master Database trên Drive sau khi đồng bộ.
 */
export async function syncBooksTwoWay(
  localBooks: BookRecord[],
  accessToken: string,
  spreadsheetId: string,
  userRole: UserRole = 'ADMIN'
): Promise<{
  mergedBooks: BookRecord[];
  cloudCount: number;
  localCount: number;
  hasChanges: boolean;
  hasLocalChanges: boolean;
  hasRemoteChanges: boolean;
}> {
  log.info(`[DriveSync] Bắt đầu đồng bộ 2 chiều (Vai trò: ${userRole})...`);

  // 1. Kéo dữ liệu gốc từ Master Database trên Google Drive
  const remoteBooks = await fetchBooksFromGoogleSheet(accessToken, spreadsheetId);
  log.info(`[DriveSync] Đã nạp ${remoteBooks.length} sách từ Google Sheet, local hiện có ${localBooks.length} sách.`);

  const pendingMutations = getPendingBookMutations();
  const lastSyncTimestamp = getLastDriveSyncTimestamp();
  const currentSavedSheetId = (() => {
    try {
      return (JSON.parse(localStorage.getItem('library_spreadsheet_info_v2') || 'null') as SpreadsheetInfo | null)?.id;
    } catch {
      return undefined;
    }
  })();
  const isSheetEverSynced = Boolean(
    (spreadsheetId && localStorage.getItem(`sheet_synced_${spreadsheetId}`)) ||
    (spreadsheetId && localStorage.getItem('last_synced_spreadsheet_id') === spreadsheetId) ||
    (spreadsheetId && currentSavedSheetId === spreadsheetId && (lastSyncTimestamp && lastSyncTimestamp > 0)) ||
    (spreadsheetId && currentSavedSheetId === spreadsheetId && localStorage.getItem('last_drive_sync_time'))
  );
  const restoreRequired = isMasterRestoreRequired();

  if (shouldRejectEmptyDriveSnapshot({
    remoteBookCount: remoteBooks.length,
    localBookCount: localBooks.length,
    previouslySynced: isSheetEverSynced,
    pendingMutations,
    restoreRequired,
  })) {
    log.error(
      `[DriveSync] Bảo vệ dữ liệu: file đã đồng bộ trước đây nhưng lần đọc này trả về 0 sách (local=${localBooks.length}). Không áp dụng snapshot rỗng.`,
    );
    throw new Error(
      'Google Drive trả về 0 sách cho file đã từng đồng bộ. Đã giữ nguyên dữ liệu trên thiết bị để tránh xóa nhầm toàn bộ kho; hãy kiểm tra tab Khosach trong file Drive.',
    );
  }

  // Tự động đồng bộ danh sách cặp không trùng lặp (Ignored Duplicates) từ Tab Config ẩn
  try {
    await syncIgnoredDuplicatePairsWithDrive(accessToken, spreadsheetId);
  } catch {}

  const stripInternalSyncFlags = (book: BookRecord): BookRecord => {
    if ((book as any)._isMissingSheetId === undefined && (book as any)._isMissingCreatedAt === undefined) {
      return book;
    }
    const { _isMissingSheetId, _isMissingCreatedAt, ...cleanBook } = book as any;
    return cleanBook as BookRecord;
  };

  // 1b. KIỂM TRA CỜ PHỤC HỒI MASTER (Master Restore Protection)
  // Nếu local bị người dùng xóa trắng (clear all) hoặc cài đặt mới, kéo toàn bộ Master về máy
  if (restoreRequired) {
    log.info('[DriveSync] Phát hiện cờ Master Restore. Khôi phục toàn bộ sách từ Google Drive về máy...');
    setMasterRestoreRequired(false);
    clearPendingBookMutations();
    const restoredBooks = remoteBooks.map(stripInternalSyncFlags);
    return {
      mergedBooks: restoredBooks,
      cloudCount: remoteBooks.length,
      localCount: 0,
      hasChanges: restoredBooks.length > 0,
      hasLocalChanges: restoredBooks.length > 0,
      hasRemoteChanges: false,
    };
  }

  // Nếu là VIEWER, dữ liệu trên Drive luôn là tuyệt đối, không ghi đè, không thay đổi
  if (userRole === 'VIEWER') {
    const cleanRemoteBooks = remoteBooks.map(stripInternalSyncFlags);
    const hasLocalChanges = !arePaperBookListsEquivalent(localBooks, cleanRemoteBooks);
    log.info(`[DriveSync] Quyền Viewer: Cập nhật thư viện theo chuẩn Master Drive (${remoteBooks.length} cuốn, changed=${hasLocalChanges}).`);
    return {
      mergedBooks: cleanRemoteBooks,
      cloudCount: remoteBooks.length,
      localCount: localBooks.length,
      hasChanges: hasLocalChanges,
      hasLocalChanges,
      hasRemoteChanges: false,
    };
  }

  // 2. Với ADMIN/EDITOR, hợp nhất dựa trên Master Database kết hợp Hàng Đợi Mutation Ngoại Tuyến
  const mergedMap = new Map<string, BookRecord>();
  const normalizedFieldsSignature = (book: BookRecord): string =>
    Array.from(new Set(book.ai_normalized_fields || [])).sort().join(',');

  // Đưa toàn bộ sách từ Master Database trên Drive vào trước
  for (const rBook of remoteBooks) {
    if (rBook.id) {
      mergedMap.set(rBook.id, rBook);
    }
  }

  let localChangesMade = false;
  const appliedMutationIds: string[] = [];

  const resolvePreservedCreatedAt = (remoteBook?: BookRecord, localBook?: BookRecord): number | undefined => {
    const remoteHasValidCol =
      remoteBook && !(remoteBook as any)._isMissingCreatedAt && typeof remoteBook.created_at === 'number' && remoteBook.created_at > 0;
    if (remoteHasValidCol) {
      return remoteBook!.created_at;
    }
    const localCreated =
      typeof localBook?.created_at === 'number' && localBook.created_at > 0 ? localBook.created_at : 0;
    const remoteCreated =
      typeof remoteBook?.created_at === 'number' && remoteBook.created_at > 0 ? remoteBook.created_at : 0;
    const idCreated = parseCreatedTimestampFromBookId(remoteBook?.id || localBook?.id);
    if (idCreated > 0) {
      return localCreated > 0 ? Math.min(localCreated, idCreated) : idCreated;
    }
    if (localCreated > 0 && remoteCreated > 0) {
      return Math.min(localCreated, remoteCreated);
    }
    return localCreated || remoteCreated || undefined;
  };

  // 2a. ÁP DỤNG HÀNG ĐỢI BIẾN ĐỘNG (MUTATION REPLAY) NẾU CÓ
  if (pendingMutations.length > 0) {
    log.info(`[DriveSync] Đang phát lại ${pendingMutations.length} thao tác ngoại tuyến (Mutations)...`);
    for (const mutation of pendingMutations) {
      if (mutation.type === 'DELETE') {
        if (mergedMap.has(mutation.bookId)) {
          mergedMap.delete(mutation.bookId);
          localChangesMade = true;
        }
      } else if (mutation.type === 'UPDATE') {
        // Chỉ áp dụng biến động cập nhật nếu cuốn sách thực sự đang tồn tại trên Google Drive
        if (mutation.book && mergedMap.has(mutation.bookId)) {
          const remoteExisting = mergedMap.get(mutation.bookId)!;
          const preservedCreatedAt = resolvePreservedCreatedAt(remoteExisting, mutation.book);
          mergedMap.set(mutation.bookId, {
            ...remoteExisting,
            ...mutation.book,
            ...(preservedCreatedAt ? { created_at: preservedCreatedAt } : {}),
            ...(mutation.book.cover_url === undefined && remoteExisting.cover_url
              ? { cover_url: remoteExisting.cover_url }
              : {}),
            ...(mutation.book.summary === undefined && remoteExisting.summary
              ? { summary: remoteExisting.summary }
              : {}),
          });
          localChangesMade = true;
        }
      } else if (mutation.type === 'CREATE') {
        if (mutation.book) {
          mergedMap.set(mutation.bookId, mutation.book);
          localChangesMade = true;
        }
      }
      appliedMutationIds.push(mutation.id);
    }
  }

  // 2b. Đối chiếu bổ sung các sách local hiện tại với remote: Google Drive là Master Database
  const remoteIds = new Set(remoteBooks.map((b) => b.id).filter(Boolean));
  const remoteTitleAuthorMap = new Map<string, BookRecord>();
  for (const rBook of remoteBooks) {
    if (rBook.title) {
      const key = `${rBook.title.trim().toLowerCase()}:::${(rBook.author || '').trim().toLowerCase()}`;
      remoteTitleAuthorMap.set(key, rBook);
    }
  }

  // Đã từng đồng bộ file này thành công trước đó chưa?
  // CHỈ coi là nạp lần đầu lên sheet mới tinh khi: Remote hoàn toàn rỗng VÀ chưa từng có bất kỳ lần đồng bộ nào trước đây
  // Nếu file này đã từng đồng bộ, việc remoteBooks.length === 0 có nghĩa là người dùng ĐÃ XÓA TOÀN BỘ SÁCH TRÊN GOOGLE DRIVE!
  const isInitialSheetUpload = remoteBooks.length === 0 && !isSheetEverSynced;

  for (const lBook of localBooks) {
    if (!lBook.id) continue;
    const existing = mergedMap.get(lBook.id);

    if (!remoteIds.has(lBook.id)) {
      // Sách này có ở local nhưng KHÔNG CÓ trên Google Drive
      
      // 1. Kiểm tra nếu có cùng Title + Author trên Drive (trường hợp Drive bị đổi ID hoặc cột ID trống)
      const titleAuthorKey = `${(lBook.title || '').trim().toLowerCase()}:::${(lBook.author || '').trim().toLowerCase()}`;
      const matchedRemoteByTitle = remoteTitleAuthorMap.get(titleAuthorKey);
      if (matchedRemoteByTitle) {
        // Sách thực chất vẫn tồn tại trên Drive với ID khác -> Giữ nguyên bản ghi từ Drive
        continue;
      }

      // 2. Kiểm tra xem người dùng đã chủ động xóa cuốn sách này trên app hay chưa
      const hasDeleteMutation = pendingMutations.some((m) => m.bookId === lBook.id && m.type === 'DELETE');
      if (hasDeleteMutation) {
        continue;
      }

      // 3. Phân biệt chính xác giữa: "Sách mới tạo ở Local" VÀ "Sách đã bị xóa trên Google Drive"
      const hasCreateMutation = pendingMutations.some((m) => m.bookId === lBook.id && m.type === 'CREATE');
      const isCreatedAfterLastSync = Boolean(
        lastSyncTimestamp && lBook.created_at && lBook.created_at > lastSyncTimestamp
      );

      // CHỈ giữ lại và đẩy lên Drive khi đây là sách thực sự mới tạo ở Local hoặc khởi tạo sheet rỗng
      const isGenuineLocalNewBook = hasCreateMutation || isCreatedAfterLastSync || isInitialSheetUpload;

      if (isGenuineLocalNewBook) {
        log.info(`[DriveSync] Sách mới tạo ở local: "${lBook.title}" (${lBook.id}) -> Đưa lên Google Drive.`);
        mergedMap.set(lBook.id, lBook);
        localChangesMade = true;
      } else {
        // NGƯỢC LẠI: Cuốn sách này đã từng tồn tại trước lần đồng bộ gần nhất, nhưng hiện tại KHÔNG CÒN trên Google Drive
        // -> ĐÂY LÀ SÁCH ĐÃ BỊ XÓA TRỰC TIẾP TRÊN GOOGLE DRIVE (HOẶC TỪ MÁY KHÁC)
        // -> CHIỀU PULL TỪ DRIVE: TỰ ĐỘNG XÓA KHỎI LOCAL (BỎ QUA KHÔNG ĐƯA VÀO MERGEDMAP)
        // -> TUYỆT ĐỐI KHÔNG SET localChangesMade ĐỂ TRÁNH PUSH NGƯỢC LÊN DRIVE!
        log.info(`[DriveSync] Sách "${lBook.title}" (${lBook.id}) đã bị xóa trên Google Drive -> Xóa khỏi local theo chuẩn Master.`);
      }
      continue;
    }

    if (!existing) {
      mergedMap.set(lBook.id, lBook);
      localChangesMade = true;
    } else {
      // Sách có ở cả 2 nơi: Kiểm tra nếu local có mutation UPDATE hoặc nội dung thực sự thay đổi
      const hasUpdateMutation = pendingMutations.some((m) => m.bookId === lBook.id && m.type === 'UPDATE');
      const isMetadataDifferent =
        (lBook.title || '').trim() !== (existing.title || '').trim() ||
        (lBook.author || '').trim() !== (existing.author || '').trim() ||
        (lBook.category || '').trim() !== (existing.category || '').trim() ||
        (lBook.publisher || '').trim() !== (existing.publisher || '').trim() ||
        (lBook.summary || '').trim() !== (existing.summary || '').trim() ||
        (lBook.cover_url || '').trim() !== (existing.cover_url || '').trim();
      const isAiStateDifferent =
        normalizedFieldsSignature(lBook) !== normalizedFieldsSignature(existing) ||
        !!lBook.is_ai_normalized !== !!existing.is_ai_normalized;

      const preservedCreatedAt = resolvePreservedCreatedAt(existing, lBook);

      if (!isMetadataDifferent && isAiStateDifferent) {
        mergedMap.set(lBook.id, {
          ...existing,
          ai_normalized_fields: Array.from(new Set([
            ...(existing.ai_normalized_fields || []),
            ...(lBook.ai_normalized_fields || []),
          ])),
          is_ai_normalized: Boolean(existing.is_ai_normalized || lBook.is_ai_normalized),
          ...(preservedCreatedAt ? { created_at: preservedCreatedAt } : {}),
        });
        localChangesMade = true;
      } else if (hasUpdateMutation) {
        mergedMap.set(lBook.id, {
          ...existing,
          ...lBook,
          ...(preservedCreatedAt ? { created_at: preservedCreatedAt } : {}),
          updated_at: lBook.updated_at || Date.now(),
        });
        localChangesMade = true;
      } else if (isMetadataDifferent) {
        const lTime = lBook.updated_at || 0;
        const rTime = existing.updated_at || existing.created_at || 0;
        if (lTime > rTime) {
          mergedMap.set(lBook.id, {
            ...existing,
            ...lBook,
            ...(preservedCreatedAt ? { created_at: preservedCreatedAt } : {}),
            cover_url: lBook.cover_url || existing.cover_url,
            summary: lBook.summary || existing.summary,
            updated_at: lTime,
          });
          localChangesMade = true;
        } else if ((!existing.cover_url && lBook.cover_url) || (!existing.summary && lBook.summary)) {
          mergedMap.set(lBook.id, {
            ...existing,
            ...(preservedCreatedAt ? { created_at: preservedCreatedAt } : {}),
            cover_url: lBook.cover_url || existing.cover_url,
            summary: lBook.summary || existing.summary,
          });
          localChangesMade = true;
        } else if ((existing as any)._isMissingCreatedAt && preservedCreatedAt) {
          mergedMap.set(lBook.id, {
            ...existing,
            created_at: preservedCreatedAt,
          });
        }
      } else if ((existing as any)._isMissingCreatedAt && preservedCreatedAt) {
        mergedMap.set(lBook.id, {
          ...existing,
          created_at: preservedCreatedAt,
        });
      }
    }
  }

  const finalMergedList = Array.from(mergedMap.values()).map(stripInternalSyncFlags);
  const isExplicitDeleteAll = isExplicitDeletionOfRemoteBooks(
    remoteBooks.map((book) => book.id).filter(Boolean),
    pendingMutations,
  );

  const hasActualContentDifference = (listA: BookRecord[], listB: BookRecord[]): boolean => {
    if (listA.length !== listB.length) return true;
    const mapB = new Map(listB.map((b) => [b.id, b]));
    for (const a of listA) {
      const b = mapB.get(a.id);
      if (!b) return true;
      if (
        (a.title || '').trim() !== (b.title || '').trim() ||
        (a.author || '').trim() !== (b.author || '').trim() ||
        (a.category || '').trim() !== (b.category || '').trim() ||
        (a.publisher || '').trim() !== (b.publisher || '').trim() ||
        (a.summary || '').trim() !== (b.summary || '').trim() ||
        (a.cover_url || '').trim() !== (b.cover_url || '').trim() ||
        normalizedFieldsSignature(a) !== normalizedFieldsSignature(b) ||
        !!a.is_ai_normalized !== !!b.is_ai_normalized
      ) {
        return true;
      }
    }
    return false;
  };

  const hasDriveBooksMissingId = remoteBooks.some((b: any) => b._isMissingSheetId);
  const hasDriveBooksMissingCreatedAt = remoteBooks.some((b: any) => b._isMissingCreatedAt);
  const isContentChanged =
    localChangesMade ||
    hasActualContentDifference(finalMergedList, remoteBooks) ||
    hasDriveBooksMissingId ||
    hasDriveBooksMissingCreatedAt;

  if (remoteBooks.length > 0 && finalMergedList.length === 0 && !isExplicitDeleteAll) {
    log.error(
      `[DriveSync] Bảo vệ dữ liệu: từ chối ghi 0 sách khi Drive đang có ${remoteBooks.length} sách và không có lệnh xóa tường minh cho tất cả.`,
    );
    throw new Error(
      'Đã hủy đồng bộ vì kết quả sẽ xóa toàn bộ sách trên Drive nhưng không có lệnh xóa tường minh cho từng sách.',
    );
  }

  // 3. Nếu phát sinh thay đổi thực sự, ghi đè cập nhật lại lên Master Database trên Google Drive
  if (isContentChanged) {
    log.info(`[DriveSync] Đang ghi đè cập nhật ${finalMergedList.length} sách lên Google Sheet...`);
    await saveBooksToGoogleSheet(accessToken, spreadsheetId, finalMergedList, {
      allowEmpty: isExplicitDeleteAll,
    });
    // Sau khi lưu lên Google Sheet thành công, dọn dẹp các mutation đã áp dụng
    if (appliedMutationIds.length > 0) {
      removePendingBookMutationsByIds(appliedMutationIds);
      log.info(`[DriveSync] Đã xóa ${appliedMutationIds.length} mutation khỏi hàng đợi thành công.`);
    }
  } else if (appliedMutationIds.length > 0) {
    removePendingBookMutationsByIds(appliedMutationIds);
  }

  // Tự động đảm bảo các cột hiển thị trên Google Sheet được tối ưu (chỉ hiện 4 cột chính)
  try {
    if (!hasSheetColumnsOptimizedCache(spreadsheetId)) {
      applySheetColumnVisibility(accessToken, spreadsheetId).catch(() => {});
    }
  } catch {}

  // Ghi nhận mốc đồng bộ thành công cho tệp Google Sheet hiện tại
  try {
    setLastDriveSyncTimestamp(Date.now(), spreadsheetId);
  } catch {}

  const hasRemoteChanges = isContentChanged;
  const hasLocalChanges = !arePaperBookListsEquivalent(localBooks, finalMergedList);
  const hasChanges = hasLocalChanges || hasRemoteChanges;

  log.info(`[DriveSync] Đồng bộ hoàn tất: Tổng hợp ${finalMergedList.length} cuốn (Drive trước đó: ${remoteBooks.length}, Máy: ${localBooks.length}, localChanged=${hasLocalChanges}, remoteChanged=${hasRemoteChanges}).`);

  return {
    mergedBooks: finalMergedList,
    cloudCount: remoteBooks.length,
    localCount: localBooks.length,
    hasChanges,
    hasLocalChanges,
    hasRemoteChanges,
  };
}

/**
 * Dynamic Authorization Verification: Xác thực chéo vai trò dựa trên email đối chiếu với tab __CONFIG__ ẩn
 */
export async function determineCurrentUserRole(
  accessToken: string,
  spreadsheetId: string,
  userEmail: string
): Promise<UserRole> {
  const cleanEmail = (userEmail || '').trim().toLowerCase();

  // 1. Kiểm tra ưu tiên trực tiếp từ chủ sở hữu gốc (Owner) của file Google Drive
  let driveOwnerEmail = '';
  try {
    const driveStatus = await checkSpreadsheetStatusOnDrive(accessToken, spreadsheetId);
    if (driveStatus.ownerEmail) {
      driveOwnerEmail = driveStatus.ownerEmail.trim().toLowerCase();
    }
  } catch {}

  if (driveOwnerEmail && driveOwnerEmail === cleanEmail) {
    return 'ADMIN';
  }

  const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId).catch(() => null);

  if (syncState && syncState.metadata) {
    const { metadata, members } = syncState;
    const adminEmail = (driveOwnerEmail || metadata.adminEmail || '').trim().toLowerCase();

    // 2. Chỉ tài khoản trùng với adminEmail mới là ADMIN
    if (adminEmail && cleanEmail === adminEmail) {
      return 'ADMIN';
    }

    // 3. Kiểm tra danh sách thành viên trong cấu hình __CONFIG__
    const matched = members.find((member) => member.email.trim().toLowerCase() === cleanEmail);
    if (matched) {
      if (matched.role === 'Owner') {
        // Chỉ chấp nhận Owner nếu đúng là adminEmail, còn lại coi là EDITOR
        return (adminEmail && cleanEmail === adminEmail) ? 'ADMIN' : 'EDITOR';
      }
      if (matched.role === 'Editor') return 'EDITOR';
      if (matched.role === 'Viewer') return 'VIEWER';
    }

    // Nếu workspace đã bị Admin hủy liên kết
    if (metadata.status === 'unlinked' || metadata.lastAction === 'unlink') {
      throw new Error('WORKSPACE_UNLINKED');
    }
  }

  // 4. Fallback kiểm tra quyền thực tế trên Google Drive API
  try {
    const permResp = await fetch(`https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions?fields=permissions(emailAddress,role)&supportsAllDrives=true`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (permResp.ok) {
      const pData = await permResp.json();
      const userPerm = (pData.permissions || []).find(
        (p: any) => (p.emailAddress || '').trim().toLowerCase() === cleanEmail
      );
      if (userPerm) {
        if (userPerm.role === 'owner') return 'ADMIN';
        if (userPerm.role === 'writer') return 'EDITOR';
      }
    }
  } catch {}

  // 5. Fallback kiểm tra quyền ghi thực tế trên Sheet
  try {
    const testWrite = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/__CONFIG__!D1?valueInputOption=USER_ENTERED`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [['check']] }),
    });
    if (testWrite.ok) return 'EDITOR';
  } catch {}

  return 'VIEWER';
}

/**
 * Đọc Metadata cấu hình trạng thái (active / unlinked) từ Tab __CONFIG__ ẩn của Google Sheet
 */
export async function fetchSheetConfigMetadata(
  accessToken: string,
  spreadsheetId: string
): Promise<SheetConfigMetadata | null> {
  try {
    const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
    return syncState?.metadata || null;
  } catch (err) {
    log.warn('[DriveSync] fetchSheetConfigMetadata failed:', err);
    return null;
  }
}

/**
 * Cập nhật trạng thái liên kết (active hoặc unlinked) trực tiếp lên Tab __CONFIG__ ẩn của Google Sheet
 * Tuyệt đối không lưu audit logs, bảo đảm cấu hình nhẹ và nhanh.
 */
export async function updateSheetConfigStatus(
  accessToken: string,
  spreadsheetId: string,
  status: 'active' | 'unlinked',
  adminEmail?: string,
  fileName?: string
): Promise<void> {
  const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
  const existing = syncState?.metadata;
  const members = syncState?.members || [];
  const adminFromMembers = members.find((member) => member.role === 'Owner')?.email;
  
  // Ưu tiên bảo toàn adminEmail gốc, tuyệt đối không cho phép thành viên ghi đè
  let currentAdmin = (existing?.adminEmail || adminFromMembers || '').trim().toLowerCase();
  if (!currentAdmin) {
    try {
      const driveStatus = await checkSpreadsheetStatusOnDrive(accessToken, spreadsheetId);
      if (driveStatus.ownerEmail) {
        currentAdmin = driveStatus.ownerEmail.trim().toLowerCase();
      }
    } catch {}
  }
  if (!currentAdmin && adminEmail) {
    currentAdmin = adminEmail.trim().toLowerCase();
  }

  const requestingUser = (adminEmail || '').trim().toLowerCase();
  if (status === 'unlinked' && currentAdmin && requestingUser && currentAdmin !== requestingUser) {
    throw new Error('Chỉ Admin đã đăng ký trong cấu hình mới được hủy liên kết Workspace.');
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const timeVi = formatVietnameseFullDate(nowMs);
  let currentFileName = (fileName || existing?.activeFileName || '').trim();
  if (!currentFileName || currentFileName === 'Kho Sách Gia Đình') {
    try {
      const liveDriveStatus = await checkSpreadsheetStatusOnDrive(accessToken, spreadsheetId);
      if (liveDriveStatus.name && liveDriveStatus.name.trim()) {
        currentFileName = liveDriveStatus.name.trim();
      }
    } catch {}
  }
  currentFileName = currentFileName || 'Kho Sách Gia Đình';
  const fileUrl = existing?.activeFileUrl || `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit?usp=drivesdk`;

  await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
    ...existing,
    schemaVersion: 2,
    status,
    lastAction: status === 'active' ? 'link' : 'unlink',
    activeFileId: spreadsheetId,
    activeFileName: currentFileName,
    activeFileUrl: fileUrl,
    adminEmail: currentAdmin,
    linkedAccountEmail: currentAdmin,
    linkedTimestamp: existing?.linkedTimestamp || nowIso,
    linkedLocalTimeVi: existing?.linkedLocalTimeVi || timeVi,
    updatedAt: nowIso,
    updatedAtVi: timeVi,
    appName: existing?.appName || 'Kho Sách Gia Đình',
    appVersion: existing?.appVersion || CURRENT_APP_VERSION,
    members,
    ignoredDuplicatePairs: existing?.ignoredDuplicatePairs || [],
  });

  log.info(`[DriveSync] Đã cập nhật trạng thái sheet (${spreadsheetId}) thành: ${status}`);
}

/**
 * Đồng bộ tên thực tế (Live Real Title) của tệp từ Google Drive vào Tab __CONFIG__
 * - Cập nhật ô B2: Vault Name = realFileName
 * - Cập nhật ô B1: __METADATA_JSON__.activeFileName = realFileName
 * - Bảo toàn 100% dữ liệu danh sách thành viên, API keys, và thiết lập của Workspace
 * - Tự động đồng bộ lại Firestore Relay cho các thành viên nếu tài khoản là Admin
 */
export async function syncSheetConfigVaultName(
  accessToken: string,
  spreadsheetId: string,
  realFileName: string,
  adminEmail?: string
): Promise<boolean> {
  const cleanTitle = (realFileName || '').trim();
  if (!accessToken || !spreadsheetId || !cleanTitle) return false;

  try {
    const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
    if (!syncState) return false;

    const existingMeta: Partial<SheetConfigMetadata> = syncState.metadata || {};
    // Nếu tên trong cấu hình __CONFIG__ đã khớp tên thực tế trên Drive, không cần ghi đè
    if (existingMeta.activeFileName === cleanTitle) {
      return true;
    }

    log.info(`[DriveSync] Tự động đồng bộ tên file thật ("${cleanTitle}") vào Tab __CONFIG__ của Google Sheet (${spreadsheetId})...`);

    const nowIso = new Date().toISOString();
    const timeVi = formatVietnameseFullDate(nowIso);
    const members = syncState.members || [];

    const saveSuccess = await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
      ...existingMeta,
      activeFileName: cleanTitle,
      activeFileUrl: existingMeta.activeFileUrl || `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      members,
      updatedAt: nowIso,
      updatedAtVi: timeVi,
    });

    if (saveSuccess) {
      log.info(`[DriveSync] Đã cập nhật Vault Name và Metadata thành "${cleanTitle}" trong Sheet.`);
      if (members.length > 0) {
        ensureAssignedFilesPublishedForMembers(
          members,
          spreadsheetId,
          cleanTitle,
          existingMeta.adminEmail || adminEmail || ''
        ).catch(() => {});
      }
    }

    return saveSuccess;
  } catch (err) {
    log.warn('[DriveSync] syncSheetConfigVaultName thất bại:', err);
    return false;
  }
}

export async function unlinkWorkspace(
  accessToken: string,
  spreadsheetId: string,
  userEmail: string
): Promise<{ failedRevocations: string[] }> {
  const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
  const metadata = syncState?.metadata;
  const members = syncState?.members || [];
  const adminEmail = (metadata?.adminEmail || members.find((member) => member.role === 'Owner')?.email || '')
    .trim()
    .toLowerCase();

  if (!adminEmail || adminEmail !== userEmail.trim().toLowerCase()) {
    throw new Error('Chỉ Admin của Workspace mới có thể hủy liên kết.');
  }

  await updateSheetConfigStatus(accessToken, spreadsheetId, 'unlinked', userEmail);
  const failedRevocations: string[] = [];
  for (const member of members) {
    if (member.role === 'Owner' || member.email.trim().toLowerCase() === adminEmail) continue;
    if (!(await revokeFilePermission(accessToken, spreadsheetId, member.email))) {
      failedRevocations.push(member.email);
    }
  }
  // Dọn dẹp bản ghi chuyển tiếp trên Firestore
  removeAssignedFilesForWorkspace(spreadsheetId, members).catch(() => {});

  if (failedRevocations.length > 0) {
    log.warn('[DriveSync] Workspace unlinked, but some Drive permissions could not be revoked:', failedRevocations);
  }
  return { failedRevocations };
}

/**
 * Hủy liên kết Workspace và dọn sạch trạng thái trên máy thành viên
 */
export async function setMasterSyncUnlinked(
  accessToken: string,
  userEmail?: string,
  explicitFileId?: string
): Promise<void> {
  try {
    localStorage.setItem('explicitly_unlinked', 'true');
    sessionStorage.setItem('explicitly_unlinked', 'true');

    const targetFileId = explicitFileId || (() => {
      try {
        return (JSON.parse(localStorage.getItem('library_spreadsheet_info_v2') || 'null') as SpreadsheetInfo | null)?.id;
      } catch {
        return null;
      }
    })();

    if (!targetFileId || !accessToken) return;

    const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, targetFileId);
    const adminEmailVal = syncState?.metadata.adminEmail || userEmail || 'admin';
    const cleanUser = userEmail?.trim().toLowerCase();
    const adminEmailClean = adminEmailVal.trim().toLowerCase();

    if (cleanUser && adminEmailClean && cleanUser !== adminEmailClean) {
      log.warn(`[Unlink Security] Tài khoản ${cleanUser} không phải Admin.`);
      return;
    }

    if (syncState?.members && syncState.members.length > 0) {
      for (const member of syncState.members) {
        if (member.role !== 'Owner' && member.email) {
          await revokeFilePermission(accessToken, targetFileId, member.email).catch(() => {});
        }
      }
    }

    await updateSheetConfigStatus(accessToken, targetFileId, 'unlinked', userEmail);
  } catch (err) {
    log.warn('[Unlink] Lỗi setMasterSyncUnlinked:', err);
  }
}

/**
 * Ghi nhận nhật ký xử lý sách trùng lặp vào Metadata Config (Không ghi audit logs)
 */
export async function recordDuplicateResolutionRecord(
  accessToken: string,
  spreadsheetId: string,
  logItem: Omit<DuplicateResolutionLog, 'resolvedAt'>
): Promise<void> {
  try {
    const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
    if (!syncState) return;

    const existing = syncState.metadata;
    const fullLogItem: DuplicateResolutionLog = {
      ...logItem,
      resolvedAt: new Date().toISOString(),
    };

    const updatedResolved = [...(existing.resolvedDuplicates || []), fullLogItem];
    await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
      ...existing,
      resolvedDuplicates: updatedResolved,
      members: syncState.members,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    log.warn('[DriveSync] recordDuplicateResolutionRecord error:', err);
  }
}

const IGNORED_DUPLICATES_LOCAL_KEY = 'library_ignored_duplicates_v2';

/**
 * Đọc danh sách các cặp sách đã xác nhận không trùng từ bộ nhớ thiết bị
 */
export function getLocalIgnoredDuplicatePairs(scope?: 'paper' | 'ebook'): string[] {
  try {
    const raw = localStorage.getItem(IGNORED_DUPLICATES_LOCAL_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const pairs = parsed.filter((pair): pair is string => typeof pair === 'string');
        if (!scope) return pairs;
        const prefix = `${scope}::`;
        return pairs.flatMap((pair) => {
          if (pair.startsWith(prefix)) return [pair.slice(prefix.length)];
          const isLegacyPair = !pair.startsWith('paper::') && !pair.startsWith('ebook::');
          return scope === 'paper' && isLegacyPair ? [pair] : [];
        });
      }
    }
  } catch {}
  return [];
}

/**
 * Lưu danh sách các cặp sách đã xác nhận không trùng vào bộ nhớ thiết bị
 */
export function saveLocalIgnoredDuplicatePairs(pairs: string[]): void {
  try {
    localStorage.setItem(IGNORED_DUPLICATES_LOCAL_KEY, JSON.stringify(Array.from(new Set(pairs))));
  } catch {}
}

/**
 * Đồng bộ danh sách các cặp sách đã xác nhận không trùng với Google Sheet (Tab __CONFIG__ ẩn)
 */
export async function syncIgnoredDuplicatePairsWithDrive(
  accessToken: string,
  spreadsheetId: string,
  newPairsToAdd?: string[]
): Promise<string[]> {
  try {
    const local = getLocalIgnoredDuplicatePairs();
    const localPaper = getLocalIgnoredDuplicatePairs('paper')
      .map((pair) => `paper::${pair}`);
    const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
    const existingMeta = syncState?.metadata;
    const remote = existingMeta?.ignoredDuplicatePairs || [];
    const remotePaper = remote.flatMap((pair) => {
      if (pair.startsWith('ebook::')) return [];
      if (pair.startsWith('paper::')) return [pair];
      return [`paper::${pair}`];
    });
    const incoming = (newPairsToAdd || []).map((pair) =>
      pair.startsWith('paper::') ? pair : `paper::${pair}`,
    );
    const mergedList = Array.from(new Set([...localPaper, ...remotePaper, ...incoming]));
    const mergedLocal = Array.from(new Set([
      ...local,
      ...mergedList,
    ]));
    saveLocalIgnoredDuplicatePairs(mergedLocal);

    if (
      mergedList.some((pair) => !remote.includes(pair)) ||
      remote.some((pair) => pair.startsWith('ebook::')) ||
      (newPairsToAdd && newPairsToAdd.length > 0)
    ) {
      if (existingMeta) {
        await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
          ...existingMeta,
          ignoredDuplicatePairs: mergedList,
          members: syncState?.members || [],
          updatedAt: new Date().toISOString(),
        });
        log.info(`[DriveSync] Đã lưu ${mergedList.length} cặp không trùng lặp lên Google Drive __CONFIG__!`);
      }
    }

    return mergedList;
  } catch (err) {
    log.warn('[DriveSync] syncIgnoredDuplicatePairsWithDrive error:', err);
    return getLocalIgnoredDuplicatePairs('paper').map((pair) => `paper::${pair}`);
  }
}

/**
 * Tự động tìm Workspace active mà tài khoản hiện tại được xác nhận là Admin hoặc Thành viên.
 * Đọc trực tiếp tab __CONFIG__ từ từng file bảng tính khả dụng để xác định quyền chính xác.
 */
export async function autoDiscoverSharedSpreadsheets(
  accessToken: string,
  userEmail: string
): Promise<SpreadsheetInfo[]> {
  try {
    const cleanEmail = userEmail.trim().toLowerCase();
    const spreadsheets = await fetchUserSpreadsheetsFromDrive(accessToken);
    const discovered: SpreadsheetInfo[] = [];

    const savedId = (() => {
      try {
        return (JSON.parse(localStorage.getItem('library_spreadsheet_info_v2') || 'null') as SpreadsheetInfo | null)?.id;
      } catch {
        return undefined;
      }
    })();
    const orderedSheets = [...spreadsheets].sort((a, b) => {
      if (a.id === savedId) return -1;
      if (b.id === savedId) return 1;
      return 0;
    });

    const candidates = orderedSheets.slice(0, 100);
    for (let i = 0; i < candidates.length; i += 6) {
      const batch = candidates.slice(i, i + 6);
      const verified = await Promise.all(
        batch.map(async (sheet) => {
          const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, sheet.id);
          let isMember = false;
          let isAdmin = false;
          let resolvedName = sheet.name || 'Kho Sách Gia Đình';
          let adminEmail = '';

          if (syncState && syncState.metadata) {
            const meta = syncState.metadata;
            if (meta.status === 'unlinked' || meta.lastAction === 'unlink') return null;

            adminEmail = (meta.adminEmail || '').trim().toLowerCase();
            isAdmin = adminEmail === cleanEmail;
            const members = syncState.members || [];
            const matchedMember = members.find((member) => member.email.trim().toLowerCase() === cleanEmail);
            isMember = !!matchedMember;
            resolvedName =
              (sheet.name && sheet.name !== 'Kho Sách Gia Đình' ? sheet.name : null) ||
              (meta.activeFileName && meta.activeFileName !== 'Kho Sách Gia Đình' ? meta.activeFileName : null) ||
              sheet.name ||
              meta.activeFileName ||
              'Kho Sách Gia Đình';
          } else {
            // Fallback nếu chưa đọc được metadata
            const fallbackMembers = await fetchFamilyMembers(accessToken, sheet.id);
            const matchedFallback = fallbackMembers.find((member) => member.email.trim().toLowerCase() === cleanEmail);
            isMember = !!matchedFallback;
          }

          if (!isAdmin && !isMember) return null;

          const resolvedSheet: SpreadsheetInfo = {
            id: sheet.id,
            name: resolvedName,
            webViewLink: sheet.webViewLink || `https://docs.google.com/spreadsheets/d/${sheet.id}/edit`,
          };

          saveKnownSpreadsheet(resolvedSheet);
          if (isAdmin && adminEmail) {
            synchronizeDrivePermissionsWithJsonMembers(accessToken, sheet.id, adminEmail).catch((err) => {
              log.warn('[AutoDiscover] Permission audit failed:', err);
            });
          }
          return resolvedSheet;
        })
      );

      discovered.push(...verified.filter((sheet): sheet is SpreadsheetInfo => sheet !== null));
      if (discovered.length > 0) break;
    }
    return discovered;
  } catch (err) {
    log.warn('[DriveSync] autoDiscoverSharedSpreadsheets failed:', err);
    return [];
  }
}

export interface AutoDiscoverResult {
  matchedSheet: SpreadsheetInfo | null;
  role?: UserRole;
  taggedSheets: SpreadsheetInfo[];
  allCandidates: SpreadsheetInfo[];
  source: 'firestore_relay' | 'drive_app_properties' | 'cached' | 'known_spreadsheets' | 'none';
}

/**
 * Tự động dò tìm & kết nối tệp dữ liệu trung tâm đa thiết bị (Auto-Discovery Flow):
 * 1. Đọc ngầm fileId từ Firestore Relay (ưu tiên số 1 để đồng bộ tức thì trên thiết bị mới hoặc thiết bị đầu).
 * 2. Đọc __CONFIG__ của file nhận từ Firestore để xác thực trạng thái active và nhóm thành viên.
 * 3. Nếu chưa có trên Firestore, quét Google Drive tìm các file có gắn nhãn appProperties com.khosach.app.
 * 4. Đọc tab __CONFIG__ của các file gắn nhãn:
 *    - Tìm file có trạng thái liên kết (status = active) + nhóm thành viên phù hợp (Admin hoặc Member).
 *    - Nếu tìm thấy, lập tức thiết lập kết nối master cục bộ.
 *    - Nếu có nhiều file gắn nhãn nhưng chưa khớp thành viên -> trả về danh sách các file có gắn nhãn để người dùng chọn.
 */
export async function autoDiscoverCentralVault(
  accessToken: string,
  userEmail: string
): Promise<AutoDiscoverResult> {
  const cleanEmail = (userEmail || '').trim().toLowerCase();
  const taggedMap = new Map<string, SpreadsheetInfo>();

  // BƯỚC 1: Ưu tiên nhận fileId ngầm gửi qua Firestore Relay
  if (cleanEmail) {
    try {
      const relay = await consumeAssignedFileForMember(cleanEmail);
      if (relay && relay.assignedFileId && relay.status !== 'unlinked') {
        log.info(`[AutoDiscover] Đã lấy fileId ngầm từ Firestore Relay: ${relay.assignedFileId} cho ${cleanEmail}`);
        const driveStatus = await checkSpreadsheetStatusOnDrive(accessToken, relay.assignedFileId);
        
        // Chỉ liên kết khi tệp thực sự tồn tại, không bị đưa vào Thùng rác và tài khoản đã được cấp quyền Drive
        if (driveStatus.exists && !driveStatus.trashed) {
          log.info(`[AutoDiscover] Relay có fileId (${relay.assignedFileId}), đang đọc cấu hình sheet để đồng bộ...`);
          
          let syncState = null;
          try {
            syncState = await readMasterSyncStateFromGoogleSheet(accessToken, relay.assignedFileId, true);
          } catch (e) {
            log.warn('[AutoDiscover] Không đọc được syncState qua Sheets API:', e);
          }

          const meta = syncState?.metadata;
          // Nếu Workspace đã bị Admin hủy liên kết thì bỏ qua relay này
          if (meta && (meta.status === 'unlinked' || meta.lastAction === 'unlink')) {
            log.info(`[AutoDiscover] File ${relay.assignedFileId} đang ở trạng thái unlinked trên Sheet __CONFIG__, bỏ qua.`);
          } else {
            const members = syncState?.members || [];
            const adminEmailInConfig = (meta?.adminEmail || '').trim().toLowerCase();
            const isAdminInConfig = Boolean(adminEmailInConfig && adminEmailInConfig === cleanEmail);
            const matchedMember = members.find((m) => (m.email || '').trim().toLowerCase() === cleanEmail);

            // Nếu đọc được danh sách thành viên đầy đủ trong __CONFIG__ mà email không còn nằm trong nhóm -> bỏ qua
            const hasConfigMemberList = Boolean(syncState && (adminEmailInConfig || members.length > 0));
            const isAuthorizedInConfig = !hasConfigMemberList || isAdminInConfig || Boolean(matchedMember);

            if (!isAuthorizedInConfig) {
              log.info(`[AutoDiscover] Email ${cleanEmail} không còn trong danh sách thành viên của file ${relay.assignedFileId}.`);
            } else {
              // Ưu tiên:
              // 1. driveStatus.name (Tên thực tế trực tiếp từ Google Drive API hoặc Sheets API properties.title)
              // 2. relay.assignedFileName (Tên file chính xác mà Admin gửi qua Firestore Relay)
              // 3. meta?.activeFileName (Tên lưu trong sheet config nếu khác tên mặc định)
              // 4. Fallback 'Kho Sách Gia Đình'
              const resolvedName =
                (driveStatus.name && driveStatus.name !== 'Kho Sách Gia Đình' ? driveStatus.name : null) ||
                (relay.assignedFileName && relay.assignedFileName !== 'Kho Sách Gia Đình' ? relay.assignedFileName : null) ||
                driveStatus.name ||
                relay.assignedFileName ||
                (meta?.activeFileName && meta.activeFileName !== 'Kho Sách Gia Đình' ? meta.activeFileName : null) ||
                meta?.activeFileName ||
                'Kho Sách Gia Đình';

              const resolvedRole: UserRole = isAdminInConfig
                ? 'ADMIN'
                : matchedMember
                  ? (matchedMember.role === 'Owner' ? 'EDITOR' : matchedMember.role === 'Editor' ? 'EDITOR' : 'VIEWER')
                  : (relay.role === 'Owner' ? 'ADMIN' : relay.role === 'Editor' ? 'EDITOR' : 'VIEWER');

              const matched: SpreadsheetInfo = {
                id: relay.assignedFileId,
                name: resolvedName,
                webViewLink: `https://docs.google.com/spreadsheets/d/${relay.assignedFileId}/edit`,
              };

              // Lưu danh bạ file và cache LocalStorage để sẵn sàng ngay
              tagSpreadsheetAsAppCreated(accessToken, matched.id).catch(() => {});
              applySheetColumnVisibility(accessToken, matched.id).catch(() => {});
              saveKnownSpreadsheet(matched);
              try {
                localStorage.setItem('library_spreadsheet_info_v2', JSON.stringify(matched));
                localStorage.removeItem('unlinked_spreadsheet_explicitly');
                localStorage.removeItem('explicitly_unlinked');
              } catch {}

              // GIỮ NGUYÊN bản ghi trên Firestore để thành viên đăng nhập trên nhiều thiết bị khác
              // (Tablet, Web, máy mới, cài lại app) đều tự động nhận được fileId và liên kết tức thì
              // mà không cần mở rộng scope nhạy cảm drive.metadata.readonly.
              // Bản ghi chỉ bị xóa khi Admin gỡ thành viên hoặc hủy liên kết Workspace.
              log.info(`[AutoDiscover] Đã tự động liên kết qua Firestore Relay đa thiết bị: ${matched.name} (${matched.id}, vai trò: ${resolvedRole}).`);

              return {
                matchedSheet: matched,
                role: resolvedRole,
                taggedSheets: [matched],
                allCandidates: [matched],
                source: 'firestore_relay',
              };
            }
          }
        } else {
          if (driveStatus.trashed) {
            log.warn(`[AutoDiscover] File từ Firestore Relay (${relay.assignedFileId}) đã bị xóa vào thùng rác trên Drive.`);
          } else {
            log.warn(`[AutoDiscover] Tài khoản ${cleanEmail} chưa được cấp quyền Google Drive cho file ${relay.assignedFileId} (lỗi: ${driveStatus.error}). Giữ nguyên bản ghi relay.`);
          }
        }
      }
    } catch (relayErr) {
      log.warn('[AutoDiscover] Lỗi kiểm tra Firestore Relay ngầm:', relayErr);
    }
  }

  // BƯỚC 1b: Kiểm tra danh bạ các file đã biết cục bộ trên thiết bị (Known Spreadsheets)
  if (cleanEmail) {
    const known = getKnownSpreadsheets();
    for (const kSheet of known) {
      if (!kSheet.id) continue;
      try {
        const driveStatus = await checkSpreadsheetStatusOnDrive(accessToken, kSheet.id);
        if (driveStatus.exists && !driveStatus.trashed) {
          const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, kSheet.id);
          if (syncState && syncState.metadata && syncState.metadata.status !== 'unlinked') {
            const adminEmail = (syncState.metadata.adminEmail || '').trim().toLowerCase();
            const isAdmin = adminEmail === cleanEmail;
            const members = syncState.members || [];
            const matchedMember = members.find((m) => m.email.trim().toLowerCase() === cleanEmail);
            const isMember = !!matchedMember;

            if (isAdmin || isMember) {
              const role: UserRole = isAdmin ? 'ADMIN' : (matchedMember?.role === 'Editor' ? 'EDITOR' : 'VIEWER');
              const resolvedName =
                (driveStatus.name && driveStatus.name !== 'Kho Sách Gia Đình' ? driveStatus.name : null) ||
                (syncState.metadata.activeFileName && syncState.metadata.activeFileName !== 'Kho Sách Gia Đình' ? syncState.metadata.activeFileName : null) ||
                driveStatus.name ||
                kSheet.name ||
                'Kho Sách Gia Đình';

              const matched: SpreadsheetInfo = {
                id: kSheet.id,
                name: resolvedName,
                webViewLink: kSheet.webViewLink || `https://docs.google.com/spreadsheets/d/${kSheet.id}/edit`,
              };

              tagSpreadsheetAsAppCreated(accessToken, matched.id).catch(() => {});
              applySheetColumnVisibility(accessToken, matched.id).catch(() => {});
              saveKnownSpreadsheet(matched);
              log.info(`[AutoDiscover] Đã tự động kết nối lại qua danh bạ file đã biết (Known Spreadsheets): ${matched.name} (${matched.id})`);

              return {
                matchedSheet: matched,
                role,
                taggedSheets: [matched],
                allCandidates: [matched],
                source: 'known_spreadsheets',
              };
            }
          }
        }
      } catch {}
    }
  }

  // BƯỚC 2: Quét Google Drive tìm các file có gắn nhãn appProperties com.khosach.app và file được chia sẻ (sharedWithMe)
  try {
    const queries = [
      `appProperties has { key='khosach_app_id' and value='com.khosach.app' } and trashed = false`,
      `appProperties has { key='app_id' and value='com.khosach.app' } and trashed = false`,
      `appProperties has { key='app' and value='com.khosach.app' } and trashed = false`,
      `appProperties has { key='${APP_PROPERTY_KEY}' and value='${APP_PROPERTY_VALUE}' } and trashed = false`,
      "sharedWithMe = true and trashed = false",
    ];

    await Promise.all(
      queries.map(async (q) => {
        try {
          const url = new URL('https://www.googleapis.com/drive/v3/files');
          url.searchParams.set('pageSize', '30');
          url.searchParams.set('fields', 'files(id,name,webViewLink,trashed,modifiedTime,appProperties,mimeType)');
          url.searchParams.set('orderBy', 'modifiedTime desc');
          url.searchParams.set('supportsAllDrives', 'true');
          url.searchParams.set('includeItemsFromAllDrives', 'true');
          url.searchParams.set('q', q);

          const resp = await fetch(url.toString(), {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          if (!resp.ok) return;

          const data = await resp.json();
          for (const f of data.files || []) {
            if (!f.id || f.trashed) continue;
            taggedMap.set(f.id, {
              id: f.id,
              name: f.name || 'Kho Sách Gia Đình',
              webViewLink: f.webViewLink || `https://docs.google.com/spreadsheets/d/${f.id}/edit`,
            });
          }
        } catch (scanErr) {
          log.warn('[AutoDiscover] Lỗi truy vấn Drive query:', scanErr);
        }
      })
    );
  } catch (err) {
    log.warn('[AutoDiscover] Lỗi quét nhãn appProperties:', err);
  }

  const taggedSheets = Array.from(taggedMap.values());
  log.info(`[AutoDiscover] Đã tìm thấy ${taggedSheets.length} file có gắn nhãn com.khosach.app`);

  // BƯỚC 3: Đọc sheet config __CONFIG__ của các file có gắn nhãn
  for (const sheet of taggedSheets) {
    try {
      const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, sheet.id);
      if (syncState && syncState.metadata) {
        const meta = syncState.metadata;
        if (meta.status === 'unlinked' || meta.lastAction === 'unlink') {
          continue;
        }

        const adminEmail = (meta.adminEmail || '').trim().toLowerCase();
        const isAdmin = adminEmail === cleanEmail;
        const members = syncState.members || [];
        const matchedMember = members.find((m) => m.email.trim().toLowerCase() === cleanEmail);
        const isMember = !!matchedMember;

        if (isAdmin || isMember) {
          const role: UserRole = isAdmin ? 'ADMIN' : (matchedMember?.role === 'Editor' ? 'EDITOR' : 'VIEWER');
          const resolvedName =
            (sheet.name && sheet.name !== 'Kho Sách Gia Đình' ? sheet.name : null) ||
            (meta.activeFileName && meta.activeFileName !== 'Kho Sách Gia Đình' ? meta.activeFileName : null) ||
            sheet.name ||
            meta.activeFileName ||
            'Kho Sách Gia Đình';

          const matched: SpreadsheetInfo = {
            id: sheet.id,
            name: resolvedName,
            webViewLink: sheet.webViewLink || `https://docs.google.com/spreadsheets/d/${sheet.id}/edit`,
          };

          tagSpreadsheetAsAppCreated(accessToken, matched.id).catch(() => {});
          applySheetColumnVisibility(accessToken, matched.id).catch(() => {});
          saveKnownSpreadsheet(matched);

          log.info(`[AutoDiscover] Đã tự động kết nối master cục bộ tới file: ${matched.name} (${matched.id})`);
          return {
            matchedSheet: matched,
            role,
            taggedSheets,
            allCandidates: taggedSheets,
            source: 'drive_app_properties',
          };
        }
      }
    } catch (confErr) {
      log.warn(`[AutoDiscover] Lỗi kiểm tra config file ${sheet.id}:`, confErr);
    }
  }

  // BƯỚC 4: Fallback mở rộng nếu chưa có file gắn nhãn nào thỏa mãn
  const broadSheets = await autoDiscoverSharedSpreadsheets(accessToken, userEmail);
  if (broadSheets.length > 0) {
    const matched = broadSheets[0];
    const role = await determineCurrentUserRole(accessToken, matched.id, userEmail).catch(() => 'VIEWER' as UserRole);
    tagSpreadsheetAsAppCreated(accessToken, matched.id).catch(() => {});
    applySheetColumnVisibility(accessToken, matched.id).catch(() => {});
    return {
      matchedSheet: matched,
      role,
      taggedSheets,
      allCandidates: [...taggedSheets, ...broadSheets],
      source: 'drive_app_properties',
    };
  }

  // BƯỚC 5: Tự phục hồi siêu tốc (Self-Healing Shared File Fallback):
  // Nếu tài khoản thành viên chưa có relay Firestore và chưa có tag appProperties, 
  // tự động quét toàn bộ file Drive khả dụng (bao gồm file được chia sẻ) để nhận diện và kết nối tức thì.
  try {
    const allDriveSheets = await fetchUserSpreadsheetsFromDrive(accessToken);
    if (allDriveSheets.length > 0) {
      const fallbackSheet = allDriveSheets[0];
      log.info(`[AutoDiscover] Kích hoạt tự phục hồi Self-Healing với file Drive: ${fallbackSheet.name} (${fallbackSheet.id})`);
      
      tagSpreadsheetAsAppCreated(accessToken, fallbackSheet.id).catch(() => {});
      applySheetColumnVisibility(accessToken, fallbackSheet.id).catch(() => {});
      saveKnownSpreadsheet(fallbackSheet);

      let role: UserRole = 'VIEWER';
      try {
        role = await determineCurrentUserRole(accessToken, fallbackSheet.id, userEmail);
      } catch {
        role = 'VIEWER';
      }

      return {
        matchedSheet: fallbackSheet,
        role,
        taggedSheets,
        allCandidates: allDriveSheets,
        source: 'drive_app_properties',
      };
    }
  } catch (healErr) {
    log.warn('[AutoDiscover] Lỗi tự phục hồi Self-Healing:', healErr);
  }

  // BƯỚC 6: Không có file nào thỏa mãn tự động -> Trả về danh sách file có gắn nhãn để UI hiển thị cho người dùng
  return {
    matchedSheet: null,
    taggedSheets,
    allCandidates: taggedSheets,
    source: 'none',
  };
}

/**
 * ĐỒNG BỘ TOÀN VẸN CHÉO (PERMISSION AUDIT SYNC)
 * Đối chiếu danh sách quyền thực tế của Google Drive khớp hoàn toàn với danh sách thành viên được duyệt trong cấu hình JSON
 */
export async function synchronizeDrivePermissionsWithJsonMembers(
  accessToken: string,
  spreadsheetId: string,
  adminEmail: string
): Promise<void> {
  try {
    if (!spreadsheetId || !accessToken) return;
    const cleanAdminEmail = adminEmail.trim().toLowerCase();

    // Luôn xóa cache để lấy danh sách thành viên mới nhất từ Sheet
    clearSyncCaches(spreadsheetId);
    const members = await fetchFamilyMembers(accessToken, spreadsheetId, true);
    if (!members || members.length === 0) {
      log.warn('[Permission Audit] Không tìm thấy danh sách thành viên trong cấu hình, dừng kiểm toán tránh thu hồi nhầm.');
      return;
    }

    // 1. Lấy danh sách quyền đang tồn tại trên Google Drive
    const listUrl = `https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions?fields=permissions(id,emailAddress,role,type)&supportsAllDrives=true`;
    const listRes = await fetch(listUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!listRes.ok) return;

    const data = await listRes.json();
    const drivePermissions: Array<{ id: string; emailAddress?: string; role?: string; type?: string }> = data.permissions || [];

    // Bản đồ tra cứu vai trò các thành viên theo Email trong Tab Config
    const memberMap = new Map<string, 'Owner' | 'Editor' | 'Viewer'>();
    members.forEach((m) => {
      const em = m.email.trim().toLowerCase();
      if (em.includes('@')) {
        memberMap.set(em, m.role);
      }
    });

    // BƯỚC 1: TỰ PHỤC HỒI (SELF-HEALING) - Bổ sung quyền Drive cho thành viên có trong Sheet nhưng THIẾU trên Drive
    for (const [memberEmail, role] of memberMap.entries()) {
      if (memberEmail === cleanAdminEmail || role === 'Owner') continue;
      const hasPerm = drivePermissions.some(
        (p) => (p.emailAddress || '').trim().toLowerCase() === memberEmail
      );
      if (!hasPerm) {
        log.info(`[Permission Audit] Bổ sung quyền Drive tự động cho thành viên: ${memberEmail} (${role})`);
        const driveRole = role === 'Editor' ? 'writer' : 'reader';
        await fetch(
          `https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions?supportsAllDrives=true&sendNotificationEmail=false`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              role: driveRole,
              type: 'user',
              emailAddress: memberEmail,
            }),
          }
        ).catch((err) => log.warn(`[Permission Audit] Cấp quyền cho ${memberEmail} thất bại:`, err));
      }
    }

    // Đảm bảo mọi thành viên hợp lệ trong __CONFIG__ luôn có bản ghi fileId trên Firestore
    const currentState = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId).catch(() => null);
    const liveTitle = currentState?.metadata?.activeFileName || 'Kho Sách';
    const resolvedAdminEmail = (currentState?.metadata?.adminEmail || cleanAdminEmail).trim().toLowerCase();
    ensureAssignedFilesPublishedForMembers(members, spreadsheetId, liveTitle, resolvedAdminEmail).catch(() => {});

    // BƯỚC 2: Kiểm tra khớp vai trò và chỉ thu hồi quyền lạ khi danh sách thành viên trong Sheet đầy đủ
    for (const p of drivePermissions) {
      if (p.role === 'owner') continue; // Không can thiệp chủ sở hữu gốc của file

      const emailClean = p.emailAddress?.trim().toLowerCase();
      if (!emailClean) continue;

      if (emailClean === cleanAdminEmail || emailClean === resolvedAdminEmail) continue; // Giữ nguyên quyền Admin gốc

      const expectedRoleInSheet = memberMap.get(emailClean);
      if (!expectedRoleInSheet) {
        // Chỉ thu hồi quyền khi danh sách thành viên đã có ít nhất 1 thành viên khác (tránh trường hợp config chưa đọc kịp)
        if (members.length > 1) {
          log.info(`[Permission Audit] Thu hồi quyền của email không nằm trong danh sách duyệt: ${emailClean}`);
          const delUrl = `https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions/${p.id}?supportsAllDrives=true`;
          await fetch(delUrl, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${accessToken}` },
          })
            .then((delResp) => {
              if (delResp.ok || delResp.status === 204) {
                removeAssignedFileForMember(emailClean).catch(() => {});
              }
            })
            .catch(() => {});
        }
      } else {
        // Khớp vai trò thực tế trên Drive: Editor -> writer, Viewer -> reader
        const expectedDriveRole = expectedRoleInSheet === 'Editor' ? 'writer' : 'reader';
        if (p.role !== expectedDriveRole) {
          log.info(`[Permission Audit] Sửa vai trò của ${emailClean} thành ${expectedDriveRole}`);
          const patchUrl = `https://www.googleapis.com/drive/v3/files/${spreadsheetId}/permissions/${p.id}?supportsAllDrives=true`;
          await fetch(patchUrl, {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ role: expectedDriveRole }),
          }).catch(() => {});
        }
      }
    }
  } catch (err) {
    log.warn('[DriveSync] Lỗi kiểm toán đồng bộ quyền Google Drive:', err);
  }
}

/**
 * Kiểm tra xem ứng dụng có quyền GHI (drive.file) đối với tệp spreadsheet này hay không.
 * Nếu không ghi được (ví dụ tệp ngoài do người dùng chọn), trả về false.
 */
export async function verifySpreadsheetWriteAccess(
  accessToken: string,
  spreadsheetId: string,
  userEmail: string
): Promise<boolean> {
  try {
    // 1. Kiểm tra cấu trúc các Sheet trước
    const metaResp = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!metaResp.ok) return false;

    const meta = await metaResp.json();
    const sheetTitles = (meta.sheets || []).map((s: any) => s.properties?.title);

    const hasKhosach = sheetTitles.includes(KHOSACH_SHEET_TITLE);
    const hasConfig = sheetTitles.includes(CONFIG_SHEET_TITLE);

    // 2. Thử tạo các Tab thiếu
    if (!hasKhosach || !hasConfig) {
      const requests: any[] = [];
      if (!hasKhosach) {
        requests.push({
          addSheet: {
            properties: { title: KHOSACH_SHEET_TITLE, gridProperties: { frozenRowCount: 1 } },
          },
        });
      }
      if (!hasConfig) {
        requests.push({
          addSheet: {
            properties: { title: CONFIG_SHEET_TITLE, gridProperties: { frozenRowCount: 1 } },
          },
        });
      }

      const batchResp = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requests }),
      });

      if (!batchResp.ok) return false; // Thất bại do 403 Forbidden (chỉ có quyền đọc)
      await initializeSheetHeaders(accessToken, spreadsheetId, userEmail);
    } else {
      // 3. Nếu đã có sẵn cả 2 Tab, thực hiện ghi thử 1 ô dữ liệu trong Tab "Config" để kiểm nghiệm quyền Ghi thực tế
      const testResp = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${CONFIG_SHEET_TITLE}!D1?valueInputOption=USER_ENTERED`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ values: [['AppChecked']] }),
      });
      if (!testResp.ok) {
        return false; // Thất bại do không có quyền ghi (403 Forbidden)
      }
    }

    return true;
  } catch {
    return false;
  }
}
