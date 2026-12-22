import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  manifestVersion: 3,
  modules: ['@wxt-dev/module-react'],
  vite: () => ({
    plugins: [{
      name: 'deepagents-browser-glob',
      enforce: 'pre',
      resolveId(source, importer) {
        // DeepAgents only uses micromatch.isMatch, implemented by picomatch.
        // Use its browser-safe POSIX matcher for the harness's virtual Unix paths.
        if (source === 'micromatch' && importer?.includes('/node_modules/deepagents/')) {
          return this.resolve('picomatch/posix', importer, { skipSelf: true });
        }
      },
    }],
  }),
  manifest: {
    name: 'AI 网页翻译',
    description: '由 AI 驱动的网页翻译扩展。',
    permissions: ['activeTab', 'scripting', 'storage'],
    optional_host_permissions: ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*', 'http://[::1]/*'],
  },
});
