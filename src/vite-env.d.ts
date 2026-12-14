/// <reference types="vite/client" />

declare const __APP_VERSION__: string | undefined;
declare const __IS_BUILD_AAB__: boolean | undefined;

interface ImportMetaEnv {
  readonly [key: string]: any;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
