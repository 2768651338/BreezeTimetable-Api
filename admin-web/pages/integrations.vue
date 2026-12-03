<template>
  <section class="data-box">
    <div class="page-title">
      <h3>AI 解析</h3>
      <p>教务课表 AI 自主解析的模型连接配置。密钥只写入不回显，保存后立即对 App 生效。</p>
    </div>
    <div class="status-row">
      <span class="status-badge" :class="state.configured ? 'ok' : 'off'">
        {{ state.configured ? '已启用' : '未启用' }}
      </span>
      <span class="status-hint">
        {{ state.configured ? `当前生效来源：${state.source === 'database' ? '后台配置' : '环境变量'}` : '未配置时客户端会提示「AI 服务尚未配置」，不会假装成功' }}
      </span>
    </div>
    <el-form class="page-form" v-loading="loading" @submit.prevent="save">
      <el-form-item>
        <p class="form-label">模型服务地址<span>OpenAI 兼容接口，必须以 https:// 开头</span></p>
        <el-input v-model="form.baseUrl" placeholder="https://api.openai.com/v1" maxlength="2048" />
      </el-form-item>
      <el-form-item>
        <p class="form-label">模型名称<span>例如 gpt-4o-mini、deepseek-chat</span></p>
        <el-input v-model="form.model" placeholder="gpt-4o-mini" maxlength="200" />
      </el-form-item>
      <el-form-item>
        <p class="form-label">API 密钥<span>{{ state.apiKeySet ? '已设置 ' + state.apiKeyMasked + '，留空表示保持不变' : '尚未设置' }}</span></p>
        <el-input v-model="form.apiKey" type="password" show-password autocomplete="off"
          :placeholder="state.apiKeySet ? '留空保持不变' : '请输入 API 密钥'" maxlength="1024" />
        <el-checkbox v-if="state.apiKeySet" v-model="clearKey" class="clear-key">清除已保存的密钥</el-checkbox>
      </el-form-item>
      <el-row :gutter="20">
        <el-col :sm="12">
          <el-form-item>
            <p class="form-label">单次调用超时<span>10 至 120 秒</span></p>
            <el-input v-model="form.timeoutMs" type="number" min="10" max="120" />
          </el-form-item>
        </el-col>
        <el-col :sm="12">
          <el-form-item>
            <p class="form-label">单次输入上限<span>32 KiB 至 1 MiB，按 UTF-8 字节</span></p>
            <el-input v-model="form.maxInputBytes" type="number" min="32768" max="1048576" step="1024" />
          </el-form-item>
        </el-col>
      </el-row>
      <el-form-item>
        <el-checkbox v-model="form.enabled">启用 AI 解析</el-checkbox>
      </el-form-item>
      <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon class="form-error" />
      <el-button type="primary" native-type="submit" :loading="saving">保存配置</el-button>
    </el-form>
    <div class="usage-box">
      <h4>近 7 天解析用量</h4>
      <p class="usage-line">
        累计 <strong>{{ usage.total }}</strong> 次，成功 <strong>{{ usage.ok }}</strong> 次，近 7 天 <strong>{{ usage.recent }}</strong> 次。
      </p>
      <p class="usage-note">只统计次数与结果，不记录任何课表原文或个人课程内容。</p>
    </div>
  </section>
</template>
<script setup>
definePageMeta({ layout: 'default' })
const { request } = useAdmin()
const loading = ref(true)
const saving = ref(false)
const error = ref('')
const clearKey = ref(false)
const state = reactive({ configured: false, source: 'none', apiKeySet: false, apiKeyMasked: '' })
const usage = reactive({ total: 0, ok: 0, recent: 0 })
const form = reactive({ baseUrl: '', model: '', apiKey: '', timeoutMs: '60', maxInputBytes: '262144', enabled: true })

onMounted(async () => {
  try {
    const data = await request('integrations')
    Object.assign(state, data.ai)
    Object.assign(usage, data.usage)
    form.baseUrl = data.ai.baseUrl || ''
    form.model = data.ai.model || ''
    form.timeoutMs = String(Math.round((data.ai.timeoutMs || 60000) / 1000))
    form.maxInputBytes = String(data.ai.maxInputBytes || 262144)
    form.enabled = data.ai.configured || data.ai.source === 'none'
  } catch (e) { error.value = e.message } finally { loading.value = false }
})

async function save() {
  if (saving.value) return
  saving.value = true
  error.value = ''
  try {
    const seconds = Number(form.timeoutMs)
    if (!Number.isFinite(seconds) || seconds < 10 || seconds > 120) throw new Error('超时须为 10 至 120 秒')
    const bytes = Number(form.maxInputBytes)
    if (!Number.isFinite(bytes) || bytes < 32768 || bytes > 1048576) throw new Error('输入上限须为 32 KiB 至 1 MiB')
    if (form.model.trim() && !form.baseUrl.trim()) throw new Error('请先填写模型服务地址')
    await request('integrations', {
      baseUrl: form.baseUrl.trim(), model: form.model.trim(), apiKey: form.apiKey.trim(),
      timeoutMs: String(Math.round(seconds * 1000)), maxInputBytes: String(Math.round(bytes)),
      enabled: form.enabled ? '1' : '0', clearApiKey: clearKey.value ? '1' : '0'
    })
    ElMessage.success('AI 配置已保存并生效')
    form.apiKey = ''
    clearKey.value = false
    const data = await request('integrations')
    Object.assign(state, data.ai)
    Object.assign(usage, data.usage)
    if (data.ai.baseUrl) form.baseUrl = data.ai.baseUrl
    if (data.ai.model) form.model = data.ai.model
  } catch (e) { error.value = e.message } finally { saving.value = false }
}
</script>
<style scoped>
.status-row { display: flex; align-items: center; gap: 12px; margin-bottom: 18px; flex-wrap: wrap; }
.status-badge { padding: 3px 10px; border-radius: 999px; font-size: 13px; font-weight: 600; }
.status-badge.ok { background: rgba(64, 158, 255, .12); color: #409eff; }
.status-badge.off { background: rgba(144, 147, 153, .16); color: #909399; }
.status-hint { font-size: 13px; color: #909399; }
.form-label { margin: 0 0 6px; font-size: 14px; color: #303133; }
.form-label span { display: block; margin-top: 2px; font-size: 12px; color: #909399; }
.clear-key { margin-top: 8px; }
.form-error { margin-bottom: 14px; }
.usage-box { margin-top: 28px; padding-top: 18px; border-top: 1px solid rgba(128, 128, 128, .16); }
.usage-box h4 { margin: 0 0 8px; font-size: 14px; }
.usage-line { margin: 0 0 6px; font-size: 14px; }
.usage-line strong { font-variant-numeric: tabular-nums; }
.usage-note { margin: 0; font-size: 12px; color: #909399; }
</style>
