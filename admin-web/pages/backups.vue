<template><section class="data-box"><div class="page-title"><h3>云端备份</h3><p>仅展示备份元数据，不读取用户的课程详情。</p></div><div class="page-operate"><span>最近 {{rows.length}} 条备份</span><el-button type="danger" :icon="Refresh" @click="load">刷新</el-button></div><div class="page-list"><el-table v-loading="loading" :data="rows"><el-table-column prop="uid" label="UID" width="90"/><el-table-column prop="name" label="用户" min-width="150"/><el-table-column label="数据大小" min-width="140"><template #default="{row}">{{size(row.bytes)}}</template></el-table-column><el-table-column label="最近更新" min-width="180"><template #default="{row}">{{date(row.updated_at)}}</template></el-table-column></el-table></div></section></template>
<script setup>
import { ElMessage } from 'element-plus'
import { Refresh } from '@element-plus/icons-vue'
const {request}=useAdmin();const rows=ref([]);const loading=ref(false);const date=(seconds)=>seconds?new Date(Number(seconds)*1000).toLocaleString('zh-CN'):'暂无';const size=(bytes)=>bytes>1048576?`${(bytes/1048576).toFixed(1)} MB`:`${(bytes/1024).toFixed(1)} KB`
async function load(){loading.value=true;try{rows.value=(await request('backups')).rows}catch(e){ElMessage.error(e.message)}finally{loading.value=false}}onMounted(load)
</script>
