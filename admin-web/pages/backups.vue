<template><section class="data-box"><div class="page-title"><h3>云端备份</h3><p>仅展示备份元数据，不读取用户的课程详情。</p></div><div class="page-operate"><span>已显示 {{rows.length}} 条备份</span><el-button v-if="next" :loading="loading" @click="loadMore">加载更多</el-button><el-button type="danger" :icon="Refresh" @click="load">刷新</el-button></div>
<p v-if="loadError" role="alert">{{ loadError }} <el-button text @click="retryLoad">重试</el-button></p>
<div class="page-list"><el-table v-loading="loading" :data="rows"><el-table-column prop="uid" label="UID" width="90"/><el-table-column prop="name" label="用户" min-width="150"/><el-table-column label="数据大小" min-width="140"><template #default="{row}">{{size(row.bytes)}}</template></el-table-column><el-table-column label="最近更新" min-width="180"><template #default="{row}">{{date(row.updated_at)}}</template></el-table-column></el-table></div></section></template>
<script setup>
import { Refresh } from '@element-plus/icons-vue'
const { request } = useAdmin()
const rows = ref([])
const loading = ref(false)
const next = ref(null)
const loadError = ref('')
let failedCursor = null
const date = (seconds) => seconds ? new Date(Number(seconds) * 1000).toLocaleString('zh-CN') : '暂无'
const size = (bytes) => bytes > 1048576 ? `${(bytes/1048576).toFixed(1)} MB` : `${(bytes/1024).toFixed(1)} KB`
async function loadPage(cursor) {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    const page = await request(cursor ? `backups?${new URLSearchParams(cursor)}` : 'backups')
    rows.value = cursor ? [...rows.value, ...page.rows] : page.rows
    next.value = page.next
  } catch (error) {
    failedCursor = cursor
    loadError.value = error.message || '加载备份失败'
  } finally {
    loading.value = false
  }
}
const load = () => loadPage(null)
const loadMore = () => loadPage(next.value)
const retryLoad = () => loadPage(failedCursor)
onMounted(load)
</script>
