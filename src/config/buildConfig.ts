/**
 * Chế độ đóng gói và phiên bản được inject tại build-time từ package.json (qua vite.config.ts),
 * tránh đóng gói toàn bộ package.json vào bundle client.
 */
export const IS_BUILD_AAB: boolean = typeof __IS_BUILD_AAB__ !== 'undefined' ? Boolean(__IS_BUILD_AAB__) : false;

export const IS_AUTO_UPDATE_ENABLED: boolean = !IS_BUILD_AAB;
