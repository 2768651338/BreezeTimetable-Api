<template>
  <section class="data-box">
    <div class="page-title">
      <h3>应用配置</h3>
      <p>保存后，晚风课表 App 会在下次刷新配置时读取新内容。</p>
    </div>
    <el-form class="page-form" v-loading="loading" @submit.prevent="save">
      <p v-if="loadFailed" role="alert">无法读取应用配置，请刷新页面后重试。</p>
      <el-form-item><p class="form-label">应用名称</p><el-input v-model="form.name" maxlength="200" required /></el-form-item>
      <el-form-item><p class="form-label">应用简介</p><el-input v-model="form.description" type="textarea" :rows="4" maxlength="20000" /></el-form-item>
      <el-form-item><p class="form-label">官网地址</p><el-input v-model="form.website" /></el-form-item>
      <el-form-item><p class="form-label">Logo 地址</p><el-input v-model="form.logo" /></el-form-item>
      <el-form-item><p class="form-label">联系邮箱</p><el-input v-model="form.mail" /></el-form-item>

      <h4>关于页面</h4>
      <p id="about-display-hint" class="about-hint">勾选后在「设置 → 关于」显示对应内容。取消勾选可暂时隐藏，留空并保存可清除内容。</p>
      <el-form-item>
        <p class="form-label"><label for="about-record-number">备案号</label></p>
        <el-input id="about-record-number" v-model="form.aboutRecordNumber" maxlength="200" aria-describedby="about-display-hint" />
        <label class="about-toggle">
          <input v-model="form.aboutRecordNumberShow" type="checkbox" true-value="1" false-value="0" />
          显示备案号
        </label>
      </el-form-item>
      <el-form-item>
        <p class="form-label"><label for="about-copyright">版权文案</label></p>
        <el-input id="about-copyright" v-model="form.aboutCopyright" maxlength="500" aria-describedby="about-display-hint" />
        <label class="about-toggle">
          <input v-model="form.aboutCopyrightShow" type="checkbox" true-value="1" false-value="0" />
          显示版权文案
        </label>
      </el-form-item>

      <el-row :gutter="20">
        <el-col :sm="12"><el-form-item><p class="form-label">版本号<span>用于 App 更新提示</span></p><el-input v-model="form.version" required /></el-form-item></el-col>
        <el-col :sm="12"><el-form-item><p class="form-label">版本码<span>正整数</span></p><el-input v-model="form.versionCode" type="number" min="1" required /></el-form-item></el-col>
      </el-row>
      <el-form-item><p class="form-label">版本更新内容</p><el-input v-model="form.versionIntro" type="textarea" :rows="4" /></el-form-item>
      <el-form-item><p class="form-label">安卓下载地址<span>必须使用 HTTPS</span></p><el-input v-model="form.androidUrl" /></el-form-item>
      <el-button type="primary" native-type="submit" :disabled="loading || loadFailed" :loading="saving">保存配置</el-button>
    </el-form>
  </section>
</template>
<script setup>
import { ElMessage } from 'element-plus'

const { request } = useAdmin()
const loading = ref(true)
const loadFailed = ref(false)
const saving = ref(false)
const form = reactive({
  name: '', description: '', website: '', logo: '', mail: '',
  aboutRecordNumber: '', aboutRecordNumberShow: '0', aboutCopyright: '', aboutCopyrightShow: '0',
  version: '1.0.0', versionCode: '1001', versionIntro: '', androidUrl: ''
})

onMounted(async () => {
  try {
    const config = await request('config')
    for (const key of Object.keys(form)) {
      if (typeof config[key] === 'string') form[key] = config[key]
    }
    for (const key of ['aboutRecordNumberShow', 'aboutCopyrightShow']) {
      form[key] = ['1', 'true'].includes(form[key]) ? '1' : '0'
    }
  } catch (error) {
    loadFailed.value = true
    ElMessage.error(error.message)
  } finally {
    loading.value = false
  }
})

async function save() {
  if (loading.value || loadFailed.value || saving.value) return
  saving.value = true
  try {
    await request('config', { ...form })
    ElMessage.success('应用配置已保存')
  } catch (error) {
    ElMessage.error(error.message)
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.about-hint {
  color: var(--el-text-color-regular);
  text-wrap: pretty;
}

.about-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  margin-block-start: 0.35rem;
  cursor: pointer;
}

.page-form :deep(#about-record-number),
.page-form :deep(#about-copyright) {
  font-variant-numeric: tabular-nums;
}
</style>
