const esbuild = require('esbuild');
const pkg = require('./package.json');
const fs = require('fs');
const path = require('path');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

function copyCss() {
  const distDir = path.join(__dirname, 'dist');
  if (!fs.existsSync(distDir)) {
    fs.mkdirSync(distDir, { recursive: true });
  }
  for (const name of ['globalTheme.css', 'manuscriptSidebar.css']) {
    const srcCss = path.join(__dirname, 'src', 'webview', 'styles', name);
    if (fs.existsSync(srcCss)) {
      fs.copyFileSync(srcCss, path.join(distDir, name));
    }
  }
}

async function main() {
  const extCtx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'node',
    mainFields: ['module', 'main'],
    outfile: 'dist/extension.js',
    external: ['vscode'],
    define: { __APP_VERSION__: JSON.stringify(pkg.version) },
    logLevel: 'info',
  });

  const webviewCtx = await esbuild.context({
    entryPoints: ['src/webview/index.ts'],
    bundle: true,
    format: 'iife',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'browser',
    outfile: 'dist/webview.js',
    define: { __APP_VERSION__: JSON.stringify(pkg.version) },
    logLevel: 'info',
  });

  const compareCtx = await esbuild.context({
    entryPoints: ['src/webview/compare.ts'],
    bundle: true,
    format: 'iife',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'browser',
    outfile: 'dist/compare.js',
    define: { __APP_VERSION__: JSON.stringify(pkg.version) },
    logLevel: 'info',
  });

  const sidebarCtx = await esbuild.context({
    entryPoints: ['src/webview/manuscriptSidebar.ts'],
    bundle: true,
    format: 'iife',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'browser',
    outfile: 'dist/manuscriptSidebar.js',
    logLevel: 'info',
  });

  copyCss();

  if (watch) {
    await extCtx.watch();
    await webviewCtx.watch();
    await compareCtx.watch();
    await sidebarCtx.watch();
  } else {
    await extCtx.rebuild();
    await webviewCtx.rebuild();
    await compareCtx.rebuild();
    await sidebarCtx.rebuild();
    await extCtx.dispose();
    await webviewCtx.dispose();
    await compareCtx.dispose();
    await sidebarCtx.dispose();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
