<template>
  <div>
    <header class="header">
      <button class="menu-toggle" aria-label="展开或收起导航菜单" :aria-expanded="menuShow" @click="menuShow=!menuShow">☰</button>
      <div class="logo"><NuxtLink to="/dashboard">晚风课表</NuxtLink></div>
      <div class="header-operate"><span class="admin-name">{{ name }}</span><el-button type="danger" size="small" :loading="exiting" @click="logout">退出</el-button></div>
    </header>
    <div class="main">
      <div class="mobile-mask" :class="{show:menuShow}" @click="menuShow=false"></div>
      <aside class="menu" :class="{show:menuShow}">
        <el-menu :default-active="route.path" router>
          <el-menu-item index="/dashboard"><el-icon><HomeFilled /></el-icon><span>仪表盘</span></el-menu-item>
          <el-sub-menu index="users"><template #title><el-icon><UserFilled /></el-icon><span>用户模块</span></template><el-menu-item index="/users">用户管理</el-menu-item></el-sub-menu>
          <el-sub-menu index="timetable"><template #title><el-icon><Calendar /></el-icon><span>课表模块</span></template><el-menu-item index="/backups">云端备份</el-menu-item><el-menu-item index="/shares">分享口令</el-menu-item></el-sub-menu>
          <el-sub-menu index="app"><template #title><el-icon><Menu /></el-icon><span>应用模块</span></template><el-menu-item index="/config">应用配置</el-menu-item><el-menu-item index="/integrations">AI 解析</el-menu-item><el-menu-item index="/security">账号安全</el-menu-item></el-sub-menu>
        </el-menu>
      </aside>
      <main class="page-main">
        <nav class="tabs-bar" aria-label="已打开的页面">
          <div class="tabs-scroll">
            <div v-for="tab in tabs" :key="tab.path" class="tab-item" :class="{active:route.path===tab.path}">
              <button type="button" class="tab-link" :aria-current="route.path===tab.path ? 'page' : undefined" @click="navigateTo(tab.path)">{{ tab.name }}</button>
              <button v-if="tabs.length>1" type="button" class="tab-close" :aria-label="`关闭${tab.name}`" @click="closeTab(tab.path)"><el-icon aria-hidden="true"><Close /></el-icon></button>
            </div>
          </div>
          <el-dropdown v-if="tabs.length>1" trigger="click" @command="tabCommand">
            <button type="button" class="tab-more">更多<el-icon aria-hidden="true"><ArrowDown /></el-icon></button>
            <template #dropdown><el-dropdown-menu><el-dropdown-item command="other">关闭其他</el-dropdown-item><el-dropdown-item command="all">关闭全部</el-dropdown-item></el-dropdown-menu></template>
          </el-dropdown>
        </nav>
        <slot />
        <footer class="footer">© 2026 晚风课表独立服务</footer>
      </main>
    </div>
  </div>
</template>
<script setup>
const route = useRoute()
const { token, name, mustChangePassword, request } = useAdmin()
const menuShow = ref(false)
const exiting = ref(false)
const labels = { '/dashboard':'仪表盘', '/users':'用户管理', '/backups':'云端备份', '/shares':'分享口令', '/config':'应用配置', '/integrations':'AI 解析', '/security':'账号安全' }
const tabs = ref([{path:'/dashboard',name:'仪表盘'}])
onMounted(() => {
  token.value = sessionStorage.getItem('adminToken') || ''
  name.value = sessionStorage.getItem('adminName') || ''
  mustChangePassword.value = sessionStorage.getItem('adminMustChangePassword') === '1'
  if (!token.value) navigateTo('/')
  const saved = sessionStorage.getItem('adminTabs')
  if (saved) { try { const parsed=JSON.parse(saved); if(Array.isArray(parsed)) tabs.value=parsed.filter(t=>labels[t.path]) } catch {} }
  if (mustChangePassword.value && route.path !== '/security') navigateTo('/security')
  else openTab(route.path)
})
watch(() => route.path, (path) => { if(mustChangePassword.value&&path!=='/security'){navigateTo('/security');return} openTab(path); menuShow.value=false })
function openTab(path) { if(labels[path]&&!tabs.value.some(t=>t.path===path)) tabs.value.push({path,name:labels[path]}); sessionStorage.setItem('adminTabs',JSON.stringify(tabs.value)) }
async function closeTab(path) {
  const index = tabs.value.findIndex(tab => tab.path === path)
  if (index < 0 || tabs.value.length <= 1) return
  tabs.value = tabs.value.filter(tab => tab.path !== path)
  if (route.path === path) await navigateTo(tabs.value[Math.max(0, index - 1)].path)
  sessionStorage.setItem('adminTabs', JSON.stringify(tabs.value))
}
async function tabCommand(command) {
  if (command !== 'all' && command !== 'other') return
  const path = command === 'all' && !mustChangePassword.value ? '/dashboard' : route.path
  tabs.value = [{ path, name: labels[path] }]
  if (route.path !== path) await navigateTo(path)
  sessionStorage.setItem('adminTabs', JSON.stringify(tabs.value))
}
async function logout() { if(exiting.value)return; exiting.value=true; try { await request('logout',{}); token.value=''; mustChangePassword.value=false; sessionStorage.clear(); await navigateTo('/') } finally { exiting.value=false } }
</script>
