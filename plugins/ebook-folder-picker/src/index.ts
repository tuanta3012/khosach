import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export interface PickedEbookFolder {
  cancelled?: boolean;
  uri?: string;
  folderName?: string;
}

export interface EbookFolderContents {
  folderName: string;
  files: string[];
}

export interface EbookFolderScanProgress {
  scannedItems: number;
  ebookCount: number;
}

export interface CachedEbookFile {
  fileName: string;
}

export interface EbookFolderPickerPlugin {
  pickFolder(): Promise<PickedEbookFolder>;
  listEbooks(options: { uri: string }): Promise<EbookFolderContents>;
  cacheEbook(options: { uri: string; relativePath: string }): Promise<CachedEbookFile>;
  deleteCachedEbook(options: { fileName: string }): Promise<void>;
  addListener(
    eventName: 'scanProgress',
    listenerFunc: (progress: EbookFolderScanProgress) => void
  ): Promise<PluginListenerHandle>;
}

export const EbookFolderPicker = registerPlugin<EbookFolderPickerPlugin>('EbookFolderPicker');
