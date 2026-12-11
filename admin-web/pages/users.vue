<template><section class="data-box"><div class="page-title"><h3>用户管理</h3><p>已显示 {{ rows.length }} 个账号。停用账号会撤销其 App 会话与推送绑定。</p></div><div class="page-operate"><el-input v-model="query" placeholder="搜索用户名或用户编号" clearable style="max-width:340px" @keyup.enter="search"><template #append><el-button :icon="Search" @click="search">搜索</el-button></template></el-input><el-button type="danger" :icon="Refresh" @click="load">刷新</el-button></div>
<p v-if="loadError" role="alert">{{ loadError }} <el-button text @click="retryLoad">重试</el-button></p>
<div class="page-list"><el-table v-loading="loading" :data="rows"><el-table-column prop="id" label="UID" width="75"/><el-table-column prop="name" label="用户名" min-width="130"/><el-table-column label="手机号" min-width="130"><template #default="{row}">{{row.phone||'未绑定'}}</template></el-table-column><el-table-column label="状态" width="90"><template #default="{row}"><el-tag :type="row.disabled?'danger':'success'">{{row.disabled?'已停用':'正常'}}</el-tag></template></el-table-column><el-table-column label="最近备份" min-width="160"><template #default="{row}">{{date(row.backup_at)}}</template></el-table-column><el-table-column prop="sessions" label="会话" width="70"/><el-table-column label="推送" width="90"><template #default="{row}">{{row.push_bound?'已绑定':'未绑定'}}</template></el-table-column><el-table-column label="操作" width="190" fixed="right"><template #default="{row}"><el-button size="small" @click="revoke(row)">撤销会话</el-button><el-button size="small" :type="row.disabled?'success':'danger'" @click="toggle(row)">{{row.disabled?'恢复':'停用'}}</el-button></template></el-table-column></el-table></div><el-button v-if="next !== null" :loading="loading" @click="loadMore">加载更多</el-button></section></template>
<script setup>
import { ElMessage, ElMessageBox } from 'element-plus'
import { Search, Refresh } from '@element-plus/icons-vue'
const { request } = useAdmin()
const rows = ref([])
const next = ref(null)
const query = ref('')
const activeQuery = ref('')
const loading = ref(false)
const loadError = ref('')
let failedPage = null
const date=(seconds)=>seconds?new Date(Number(seconds)*1000).toLocaleString('zh-CN'):'暂无'
async function loadPage(before, searchTerm) {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  failedPage = null
  try {
    const data = await request(`users?${new URLSearchParams({ q: searchTerm, before })}`)
    rows.value = before ? [...rows.value, ...data.rows] : data.rows
    activeQuery.value = searchTerm
    next.value = data.next
  } catch (error) {
    failedPage = { before, searchTerm }
    loadError.value = error.message || '加载用户列表失败'
  } finally {
    loading.value = false
  }
}
const load = () => loadPage('', activeQuery.value)
const search = () => loadPage('', query.value)
const loadMore = () => loadPage(String(next.value), activeQuery.value)
const retryLoad = () => {
  if (failedPage) return loadPage(failedPage.before, failedPage.searchTerm)
}
async function revoke(row) {
  try {
    await ElMessageBox.confirm(`将退出 ${row.name} 的全部 App 登录设备。`, '撤销会话', { type: 'warning' })
  } catch { return }
  try {
    await request('sessions/revoke', { uid: row.id })
    ElMessage.success('已撤销会话')
    await load()
  } catch (error) { ElMessage.error(error.message) }
}
async function toggle(row) {
  const disabled = row.disabled ? 0 : 1
  let password
  try {
    const result = await ElMessageBox.prompt(
      disabled ? `停用后 ${row.name} 无法访问云端数据。` : `恢复 ${row.name} 的账号访问权限。`,
      '验证管理员身份',
      { type: 'warning', inputType: 'password', inputPlaceholder: '请输入当前管理员密码',
        confirmButtonText: '确认更新', cancelButtonText: '取消', inputValidator: value => Boolean(value) || '请输入当前管理员密码' }
    )
    password = result.value
  } catch { return }
  try {
    await request('users/update', { uid: row.id, disabled, password })
    ElMessage.success('账号状态已更新')
    await load()
  } catch (error) { ElMessage.error(error.message) }
}
onMounted(load)
</script>
