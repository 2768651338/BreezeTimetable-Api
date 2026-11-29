export default defineNuxtConfig({
  ssr: false,
  devtools: { enabled: false },
  dir: { public: 'public' },
  buildDir: process.env.YUNSHU_BUILD_DIR || '.nuxt',
  devServer: { port: Number(process.env.ADMIN_PORT || 3000) },
  nitro: {
    output: { publicDir: process.env.YUNSHU_GENERATE_DIR || 'dist' },
    devProxy: { '/admin/api': { target: `${process.env.API_PROXY_TARGET || 'http://127.0.0.1:8080'}/admin/api`, changeOrigin: false } },
    routeRules: { '/admin/api/**': { proxy: `${process.env.API_PROXY_TARGET || 'http://127.0.0.1:8080'}/admin/api/**` } }
  },
  app: {
    head: { titleTemplate: '%s - 晚风课表管理后台', htmlAttrs: { lang: 'zh-CN' },
      meta: [{ charset: 'utf-8' }, { name: 'viewport', content: 'width=device-width,initial-scale=1' }] }
  },
  css: ['element-plus/dist/index.css', '@/assets/base.css'],
  plugins: ['@/plugins/element-plus'],
  vite: { optimizeDeps: { include: ['element-plus', '@element-plus/icons-vue'] } },
  compatibilityDate: '2026-11-17'
})
