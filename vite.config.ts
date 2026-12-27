import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

// BASE_PATH используется при деплое на GitHub Pages в подпапку: BASE_PATH=/coviewing/ npm run build.
// При монолитном хостинге (npm start) и локально BASE_PATH не задан — корень '/'.
const base = process.env.BASE_PATH || '/';

/**
 * GitHub Pages отдаёт статику без SPA-fallback: прямой заход на /<repo>/room/<id>
 * (ссылка-приглашение) получает 404.html. Скрипт в нём переписывает адрес
 * в /<repo>/?p=room/<id>, а клиент при загрузке читает ?p=... и восстанавливает маршрут.
 * Файл генерируется на этапе сборки из фактического base, чтобы не зависеть от имени репозитория.
 */
function pagesFallbackPlugin(): Plugin {
  return {
    name: 'coviewing-pages-404',
    apply: 'build',
    closeBundle() {
      const normalized = base.endsWith('/') ? base : `${base}/`;
      const html = `<!doctype html>
<html lang="ru">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>CoViewing</title>
    <script>
      (function () {
        var base = ${JSON.stringify(normalized)};
        var path = location.pathname;
        var rest = path.indexOf(base) === 0 ? path.slice(base.length) : path.replace(/^\\/+/, '');
        location.replace(base + '?p=' + encodeURIComponent(rest));
      })();
    </script>
  </head>
  <body></body>
</html>
`;
      writeFileSync(join(process.cwd(), 'dist', '404.html'), html, 'utf8');
      // .nojekyll — чтобы GitHub Pages не прогонял сборку через Jekyll и отдавал /assets как есть.
      writeFileSync(join(process.cwd(), 'dist', '.nojekyll'), '', 'utf8');
    },
  };
}

export default defineConfig({
  base,
  plugins: [pagesFallbackPlugin()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787' },
      '/ws': { target: 'ws://127.0.0.1:8787', ws: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
  },
});
