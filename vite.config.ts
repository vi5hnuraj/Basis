import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
// The sandbox UI's entry is apps/web/index.html; the index.html at the repository root is the static demo site.
export default defineConfig({root:fileURLToPath(new URL('apps/web',import.meta.url)),server:{host:'127.0.0.1',proxy:{'/api':'http://127.0.0.1:3100'}},build:{outDir:fileURLToPath(new URL('dist/web',import.meta.url)),emptyOutDir:true}});
