/// <reference lib="webworker" />

export type AudioPackagerWorkerRequest =
  | {
      id: number;
      type: 'encodeBase64';
      buffer: ArrayBuffer;
    }
  | {
      id: number;
      type: 'decodeBase64';
      base64: string;
    };

export type AudioPackagerWorkerResponse =
  | {
      id: number;
      ok: true;
      type: 'encodeBase64';
      base64: string;
    }
  | {
      id: number;
      ok: true;
      type: 'decodeBase64';
      buffer: ArrayBuffer;
    }
  | {
      id: number;
      ok: false;
      error: string;
    };

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = new Array(Math.ceil(bytes.length / chunkSize));
  let partIdx = 0;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts[partIdx] = String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    partIdx += 1;
  }
  return btoa(parts.join(''));
}

function decodeBase64ToBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

const workerScope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<AudioPackagerWorkerRequest>) => void) | null;
  postMessage(message: AudioPackagerWorkerResponse, transfer?: Transferable[]): void;
};

workerScope.onmessage = (event) => {
  const message = event.data;
  try {
    if (message.type === 'encodeBase64') {
      const base64 = encodeBase64(new Uint8Array(message.buffer));
      workerScope.postMessage({ id: message.id, ok: true, type: 'encodeBase64', base64 });
      return;
    }
    if (message.type === 'decodeBase64') {
      const buffer = decodeBase64ToBuffer(message.base64);
      workerScope.postMessage(
        { id: message.id, ok: true, type: 'decodeBase64', buffer },
        [buffer],
      );
      return;
    }
    workerScope.postMessage({
      id: (message as { id: number }).id,
      ok: false,
      error: 'Unsupported audio packager worker operation.',
    });
  } catch (error) {
    workerScope.postMessage({
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
