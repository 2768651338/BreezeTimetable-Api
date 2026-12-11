<template><section class="data-box"><div class="page-title"><h3>分享口令</h3><p>查看分享记录，撤销后该口令立即无法导入。</p></div><div class="page-operate"><span>已显示 {{rows.length}} 条分享</span><el-button v-if="next" :loading="loading" @click="loadMore">加载更多</el-button><el-button type="danger" :icon="Refresh" @click="load">刷新</el-button></div>
<p v-if="loadError" role="alert">{{ loadError }} <el-button text @click="retryLoad">重试</el-button></p>
<div class="page-list"><el-table v-loading="loading" :data="rows"><el-table-column prop="code" label="口令" width="110"/><el-table-column label="创建用户" min-width="120"><template #default="{row}">{{row.name||'匿名'}}</template></el-table-column><el-table-column label="大小" width="100"><template #default="{row}">{{size(row.bytes)}}</template></el-table-column><el-table-column label="创建时间" min-width="160"><template #default="{row}">{{date(row.created_at)}}</template></el-table-column><el-table-column label="过期时间" min-width="160"><template #default="{row}">{{date(row.expires_at)}}</template></el-table-column><el-table-column label="操作" width="90" fixed="right"><template #default="{row}"><el-button type="danger" size="small" @click="revoke(row)">撤销</el-button></template></el-table-column></el-table></div></section></template>
<script setup>
import { ElMessage, ElMessageBox } from 'element-plus'
import { Refresh } from '@element-plus/icons-vue'
const {request}=useAdmin();const rows=ref([]);const loading=ref(false);const date=(ms)=>ms?new Date(Number(ms)).toLocaleString('zh-CN'):'暂无';const size=(bytes)=>`${(bytes/1024).toFixed(1)} KB`
const next = ref(null)
const loadError = ref('')
let failedCursor = null
async function loadPage(cursor) {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    const page = await request(cursor ? `shares?${new URLSearchParams(cursor)}` : 'shares')
    rows.value = cursor ? [...rows.value, ...page.rows] : page.rows
    next.value = page.next
  } catch (error) {
    failedCursor = cursor
    loadError.value = error.message || '加载分享失败'
  } finally {
    loading.value = false
  }
}
const load = () => loadPage(null)
const loadMore = () => loadPage(next.value)
const retryLoad = () => loadPage(failedCursor)
async function revoke(row) {
  try {
    await ElMessageBox.confirm(`口令 ${row.code} 将立即无法导入。`, '撤销分享', { type: 'warning' })
  } catch { return }
  try {
    await request('shares/revoke', { code: row.code })
    rows.value = rows.value.filter((item) => item.code !== row.code)
    ElMessage.success('分享已撤销')
  } catch (error) {
    ElMessage.error(error.message)
  }
}
onMounted(load)
</script>
