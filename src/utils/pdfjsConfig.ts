/**
 * Shared PDF.js document options pointing to self-hosted decoder assets copied to /pdfjs/
 * by vite.config.ts (works offline in Capacitor Android APK/AAB and in Vite dev server).
 *
 * Enabling wasmUrl / iccUrl / cMapUrl / standardFontDataUrl fixes missing images encoded with
 * JPEG 2000 (JPX), JBIG2, or ICC/CMYK color profiles, and disables native ImageDecoder which
 * can silently drop embedded images on Android Chromium WebView.
 */
export function resolvePdfjsAssetBaseUrl(): string {
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL('./pdfjs/', window.location.href).toString();
    } catch {
      return '/pdfjs/';
    }
  }
  return '/pdfjs/';
}

export function getPdfjsDocumentAssetOptions(): {
  cMapUrl: string;
  cMapPacked: boolean;
  iccUrl: string;
  standardFontDataUrl: string;
  wasmUrl: string;
  isImageDecoderSupported: boolean;
} {
  const base = resolvePdfjsAssetBaseUrl();
  return {
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    iccUrl: `${base}iccs/`,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    isImageDecoderSupported: false,
  };
}
