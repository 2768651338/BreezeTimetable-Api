<template>
  <div>
    <section class="data-box">
      <div class="page-title"><h3>欢迎使用晚风课表管理后台</h3><p>独立课表账号、备份和分享服务的运营面板</p></div>
      <el-button v-if="canOpen('/config')" type="primary" :icon="Setting" @click="navigateTo('/config')">应用配置</el-button>
    </section>
    <section class="data-box">
      <div class="page-title"><h3>数据统计</h3></div>
      <el-button :icon="Refresh" :loading="loading" @click="load">刷新统计</el-button>
      <p v-if="loadError" role="alert">{{ loadError }}</p>
      <p v-if="lastLoaded" class="capability-note">最近更新 {{ lastLoaded }}</p>
      <div v-if="data" class="stats"><div v-for="item in stats" :key="item.label" class="stat"><strong>{{ item.value }}</strong><span>{{ item.label }}</span></div></div>
      <div v-else-if="loading" class="loading" role="status">正在读取服务数据…</div>
    </section>
    <section class="data-box">
      <div class="page-title"><h3>服务能力</h3></div>
      <div v-for="item in capabilities" :key="item.key" class="capability"><span>{{ item.label }}</span><el-tag :type="item.on?'success':'info'">{{ item.on?'已配置':'未配置' }}</el-tag></div>
      <p v-if="canOpen('/integrations')" class="capability-note">在 <NuxtLink to="/integrations">集成配置</NuxtLink> 里填写密钥即可随时开关；未配置的能力客户端不会显示入口。</p>
    </section>
    <section v-if="data && canOpen('/config')" class="data-box">
      <div class="page-title">
        <h3>数据库维护</h3>
        <p v-if="data.schemaManaged">请在维护终端使用数据库维护账号执行结构迁移。</p>
        <p v-else>重新导入数据库表结构，适用于维护操作。</p>
      </div>
      <el-button v-if="!data.schemaManaged" type="danger" :loading="maintaining" @click="maintainSchema">重新导入表结构</el-button>
    </section>
  </div>
</template>
<script setup>
import { ElMessage, ElMessageBox } from 'element-plus'
import { Refresh, Setting } from '@element-plus/icons-vue'
const { request, canOpen } = useAdmin()
const data = ref(null)
const loading = ref(false)
const loadError = ref('')
const lastLoaded = ref('')
const maintaining = ref(false)
const CAPABILITIES=[['sms','短信登录'],['uniVerify','本机号码登录'],['campus','云枢校园'],['push','消息推送'],['mail','邮箱发信'],['ai','AI 课表解析']]
const capabilities=computed(()=>data.value&&data.value.integrations?CAPABILITIES.map(([key,label])=>({key,label,on:Boolean(data.value.integrations[key])})):[])
const stats=computed(()=>data.value?[['用户总数',data.value.users],['云端备份',data.value.backups],['分享口令',data.value.shares],['有效会话',data.value.activeSessions]].map(([label,value])=>({label,value})):[])
async function load() {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    data.value = await request('overview')
    lastLoaded.value = new Date().toLocaleString()
  } catch (error) {
    loadError.value = `${error.message || '读取统计失败'}。可点击「刷新统计」重试。`
  } finally {
    loading.value = false
  }
}
async function maintainSchema(){
  let password
  try{
    ({value:password}=await ElMessageBox.prompt('此操作会重新导入数据库表结构，需要验证当前管理员密码。','重新导入表结构',{
      confirmButtonText:'验证并导入',cancelButtonText:'取消',inputType:'password',inputPlaceholder:'请输入当前管理员密码',
      inputValidator:(value)=>Boolean(value&&value.trim())||'请输入当前管理员密码'
    }))
  }catch{return}
  maintaining.value=true
  try{
    const result=await request('data/refresh',{password})
    ElMessage.success('数据表已重新导入（'+(result?.tables||0)+' 张表）')
    await load()
  }catch(e){ElMessage.error(e.message||'数据表刷新失败')
  }finally{maintaining.value=false}
}
onMounted(load)
</script>
