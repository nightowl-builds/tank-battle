import { defineConfig } from 'vite';

export default defineConfig({
  // 打包出来的 dist 放在哪个网址、哪个子文件夹下都能打开。
  base: './',
  server: { host: '127.0.0.1', port: 5173 },
  preview: { host: '127.0.0.1', port: 5173 },
  build: {
    rollupOptions: { input: { index: 'index.html', replay: 'replay.html' } },
    // 19 家 AI 的程序都在里面，本来就大。
    chunkSizeWarningLimit: 1500,
  },
  worker: { format: 'es' },
});
