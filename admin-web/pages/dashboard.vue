<template><div><section class="data-box"><div class="page-title"><h3>欢迎使用晚风课表管理后台</h3><p>独立课表账号、备份和分享服务的运营面板</p></div><el-button type="danger" :icon="Refresh" :loading="refreshing" @click="refresh">刷新数据</el-button><el-button type="primary" :icon="Setting" @click="navigateTo('/config')">应用配置</el-button></section><section class="data-box"><div class="page-title"><h3>数据统计</h3></div><div v-if="loading" class="loading">正在读取服务数据…</div><div v-else class="stats"><div v-for="item in stats" :key="item.label" class="stat"><strong>{{ item.value }}</strong><span>{{ item.label }}</span></div></div></section><section class="data-box"><div class="page-title"><h3>服务能力</h3></div><div v-for="item in capabilities" :key="item.key" class="capability"><span>{{ item.label }}</span><el-tag :type="item.on?'success':'info'">{{ item.on?'已配置':'未配置' }}</el-tag></div><p class="capability-note">在 <NuxtLink to="/integrations">集成配置</NuxtLink> 里填写密钥即可随时开关；未配置的能力客户端不会显示入口。</p></section></div></template>
<script setup>
import { ElMessage, ElMessageBox } from 'element-plus'
import { Refresh, Setting } from '@element-plus/icons-vue'
const { request }=useAdmin(); const data=ref(null); const loading=ref(true); const refreshing=ref(false)
const CAPABILITIES=[['sms','短信登录'],['uniVerify','本机号码登录'],['campus','云枢校园'],['push','消息推送'],['mail','邮箱发信'],['ai','AI 课表解析']]
const capabilities=computed(()=>data.value&&data.value.integrations?CAPABILITIES.map(([key,label])=>({key,label,on:Boolean(data.value.integrations[key])})):[])
const stats=computed(()=>data.value?[['用户总数',data.value.users],['云端备份',data.value.backups],['分享口令',data.value.shares],['有效会话',data.value.activeSessions]].map(([label,value])=>({label,value})):[])
async function load(){loading.value=true;try{data.value=await request('overview')}catch(e){ElMessage.error(e.message)}finally{loading.value=false}}
async function refresh(){
  let password
  try{
    ({value:password}=await ElMessageBox.prompt('刷新会重新导入数据表结构，需要验证当前管理员密码。','刷新数据',{
      confirmButtonText:'验证并刷新',cancelButtonText:'取消',inputType:'password',inputPlaceholder:'请输入当前管理员密码',
      inputValidator:(value)=>Boolean(value&&value.trim())||'请输入当前管理员密码'
    }))
  }catch{return}
  refreshing.value=true
  try{
    const result=await request('data/refresh',{password})
    ElMessage.success('数据表已重新导入（'+(result?.tables||0)+' 张表）')
    await load()
  }catch(e){ElMessage.error(e.message||'数据表刷新失败')
  }finally{refreshing.value=false}
}
onMounted(load)
</script>
