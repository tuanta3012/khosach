import { registerPlugin } from '@capacitor/core';

export interface PickedEbookFolder {
  cancelled?: boolean;
  uri?: string;
  folderName?: string;
}

export interface EbookFolderContents {
  folderName: string;
  files: string[];
}

export interface EbookFolderPickerPlugin {
  pickFolder(): Promise<PickedEbookFolder>;
  listEbooks(options: { uri: string }): Promise<EbookFolderContents>;
}

export const EbookFolderPicker = registerPlugin<EbookFolderPickerPlugin>('EbookFolderPicker');
