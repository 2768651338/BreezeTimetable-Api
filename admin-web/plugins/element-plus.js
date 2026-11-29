import ElementPlus from 'element-plus'
import * as icons from '@element-plus/icons-vue'

export default defineNuxtPlugin((app) => {
  app.vueApp.use(ElementPlus)
  for (const [name, component] of Object.entries(icons)) app.vueApp.component(name, component)
})
