import fs from 'fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

function stripChatAttachmentsPlugin(): Plugin {
  return {
    name: 'strip-aistudio-chat-attachments',
    closeBundle() {
      const targetDir = path.resolve(__dirname, 'dist', 'assets', 'aistudio');
      if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      const parentAssetsDir = path.resolve(__dirname, 'dist', 'assets');
      if (fs.existsSync(parentAssetsDir) && fs.readdirSync(parentAssetsDir).length === 0) {
        fs.rmSync(parentAssetsDir, { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig(() => {
  const pkgRaw = fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgRaw) as { version?: string; buildAab?: boolean };

  return {
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version || '1.0.0'),
      __IS_BUILD_AAB__: JSON.stringify(Boolean(pkg.buildAab)),
    },
    plugins: [
      react(), 
      tailwindcss(),
      stripChatAttachmentsPlugin(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
        '@khosach/ebook-folder-picker': path.resolve(__dirname, 'plugins/ebook-folder-picker/src/index.ts'),
      },
    },
    optimizeDeps: {
      exclude: ['@khosach/ebook-folder-picker'],
    },
    worker: {
      format: 'es',
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
    build: {
      chunkSizeWarningLimit: 800,
      rollupOptions: {
        output: {
          manualChunks: {
            'vendor-react': ['react', 'react-dom'],
            'vendor-icons': ['lucide-react'],
            'vendor-xlsx': ['xlsx'],
            'vendor-epub': ['epubjs', 'jszip'],
          },
        },
      },
    },
  };
});
