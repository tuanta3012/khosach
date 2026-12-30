import fs from 'fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

function stripChatAttachmentsPlugin(): Plugin {
  return {
    name: 'strip-aistudio-chat-attachments',
    closeBundle() {
      const targetDir = path.resolve(import.meta.dirname, 'dist', 'assets', 'aistudio');
      if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      const parentAssetsDir = path.resolve(import.meta.dirname, 'dist', 'assets');
      if (fs.existsSync(parentAssetsDir) && fs.readdirSync(parentAssetsDir).length === 0) {
        fs.rmSync(parentAssetsDir, { recursive: true, force: true });
      }
    },
  };
}

const PDFJS_ASSET_DIRS = ['wasm', 'iccs', 'cmaps', 'standard_fonts'] as const;

const PDFJS_MIME_TYPES: Record<string, string> = {
  '.wasm': 'application/wasm',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.bcmap': 'application/octet-stream',
  '.icc': 'application/vnd.iccprofile',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

function copyDirectoryRecursive(sourceDir: string, targetDir: string): void {
  if (!fs.existsSync(sourceDir)) return;
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const srcPath = path.join(sourceDir, entry.name);
    const dstPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function pdfjsAssetsPlugin(): Plugin {
  const pdfjsRoot = path.resolve(import.meta.dirname, 'node_modules', 'pdfjs-dist');
  return {
    name: 'khosach-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const rawPath = (req.url || '').split(/[?#]/, 1)[0];
        const decoded = decodeURIComponent(rawPath).replace(/^\/+/, '');
        const resolved = path.resolve(pdfjsRoot, decoded);
        const topDir = decoded.split('/')[0];
        if (
          !PDFJS_ASSET_DIRS.includes(topDir as (typeof PDFJS_ASSET_DIRS)[number]) ||
          !resolved.startsWith(pdfjsRoot + path.sep) ||
          !fs.existsSync(resolved) ||
          !fs.statSync(resolved).isFile()
        ) {
          next();
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        res.setHeader('Content-Type', PDFJS_MIME_TYPES[ext] || 'application/octet-stream');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        fs.createReadStream(resolved).pipe(res);
      });
    },
    closeBundle() {
      const distPdfjsRoot = path.resolve(import.meta.dirname, 'dist', 'pdfjs');
      for (const dir of PDFJS_ASSET_DIRS) {
        copyDirectoryRecursive(path.join(pdfjsRoot, dir), path.join(distPdfjsRoot, dir));
      }
    },
  };
}

export default defineConfig(() => {
  const pkgRaw = fs.readFileSync(path.resolve(import.meta.dirname, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgRaw) as { version?: string; buildAab?: boolean };

  return {
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version || '1.0.0'),
      __IS_BUILD_AAB__: JSON.stringify(Boolean(pkg.buildAab)),
    },
    plugins: [
      react(), 
      tailwindcss(),
      pdfjsAssetsPlugin(),
      stripChatAttachmentsPlugin(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
        '@khosach/ebook-folder-picker': path.resolve(import.meta.dirname, 'plugins/ebook-folder-picker/src/index.ts'),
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
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) {
              return 'vendor-react';
            }
            if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(id)) {
              return 'vendor-icons';
            }
            if (/[\\/]node_modules[\\/]xlsx[\\/]/.test(id)) {
              return 'vendor-xlsx';
            }
            if (/[\\/]node_modules[\\/](epubjs|jszip)[\\/]/.test(id)) {
              return 'vendor-epub';
            }
            if (/[\\/]node_modules[\\/](firebase|@firebase)[\\/]/.test(id)) {
              return 'vendor-firebase';
            }
            if (/[\\/]node_modules[\\/]@google[\\/]genai[\\/]/.test(id)) {
              return 'vendor-genai';
            }
            return undefined;
          },
        },
      },
    },
  };
});
