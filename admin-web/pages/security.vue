<template>
  <section class="data-box">
    <div class="page-title">
      <h3>账号安全</h3>
      <p>修改管理员登录密码。修改后，其它管理会话会退出。</p>
    </div>
    <el-alert v-if="mustChangePassword" title="当前仍在使用默认密码，请先修改后再继续使用管理后台。" type="warning" :closable="false" show-icon style="margin-bottom:20px" />
    <el-form class="page-form" label-position="top" @submit.prevent="save">
      <el-form-item label="当前密码">
        <el-input v-model="form.currentPassword" type="password" autocomplete="current-password" show-password maxlength="1024" required />
      </el-form-item>
      <el-form-item label="新密码">
        <el-input v-model="form.newPassword" type="password" autocomplete="new-password" show-password minlength="8" maxlength="1024" required />
      </el-form-item>
      <el-form-item label="确认新密码">
        <el-input v-model="form.confirmPassword" type="password" autocomplete="new-password" show-password minlength="8" maxlength="1024" required @keyup.enter="save" />
      </el-form-item>
      <el-button type="primary" native-type="submit" :loading="saving">更新密码</el-button>
    </el-form>
  </section>
</template>

<script setup>
import { ElMessage } from 'element-plus'

const { request, mustChangePassword } = useAdmin()
const saving = ref(false)
const form = reactive({ currentPassword: '', newPassword: '', confirmPassword: '' })

async function save() {
  if (saving.value) return
  saving.value = true
  try {
    await request('password', form)
    form.currentPassword = ''
    form.newPassword = ''
    form.confirmPassword = ''
    mustChangePassword.value = false
    sessionStorage.removeItem('adminMustChangePassword')
    ElMessage.success('管理员密码已更新')
    await navigateTo('/dashboard')
  } catch (error) {
    ElMessage.error(error.message)
  } finally {
    saving.value = false
  }
}
</script>
