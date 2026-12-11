<template>
  <div>
  <section class="data-box">
    <div class="page-title">
      <h3>账号安全</h3>
      <p>修改管理员登录密码。修改后，其它管理会话会退出。</p>
    </div>
    <el-alert v-if="mustChangePassword" title="请先更换管理员初始密码，再继续使用管理后台。" type="warning" :closable="false" show-icon style="margin-bottom:20px" />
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
  <section v-if="role === 'owner' && !mustChangePassword" class="data-box">
    <div class="page-title">
      <h3>开通管理员</h3>
      <p>初始密码请通过私密渠道交给本人。新管理员首次登录时必须更换密码。</p>
    </div>
    <el-form class="page-form" label-position="top" @submit.prevent="createAdmin">
      <el-form-item label="管理员账号">
        <el-input v-model.trim="newAdmin.name" autocomplete="off" pattern="[a-zA-Z0-9_.\-]{3,64}" placeholder="3 至 64 位字母、数字、点、下划线或连字符" maxlength="64" required />
      </el-form-item>
      <el-form-item label="角色">
        <el-select v-model="newAdmin.role">
          <el-option value="viewer" label="只读 · 查看仪表盘" />
          <el-option value="operator" label="运营 · 管理用户与课表分享" />
          <el-option value="integrations" label="集成管理 · 配置和测试第三方服务" />
        </el-select>
      </el-form-item>
      <el-form-item label="新账号初始密码">
        <el-input v-model="newAdmin.initialPassword" type="password" autocomplete="new-password" minlength="16" maxlength="1024" show-password required />
      </el-form-item>
      <el-form-item label="你的当前管理员密码">
        <el-input v-model="newAdmin.currentPassword" type="password" autocomplete="current-password" maxlength="1024" show-password required />
      </el-form-item>
      <el-button type="primary" native-type="submit" :loading="creating">开通账号</el-button>
    </el-form>
  </section>
  </div>
</template>

<script setup>
import { ElMessage } from 'element-plus'

const { request, mustChangePassword, homePath, role } = useAdmin()
const saving = ref(false)
const form = reactive({ currentPassword: '', newPassword: '', confirmPassword: '' })
const creating = ref(false)
const newAdmin = reactive({ name: '', role: 'viewer', initialPassword: '', currentPassword: '' })

async function createAdmin() {
  if (creating.value) return
  creating.value = true
  try {
    const account = await request('admins/create', newAdmin)
    ElMessage.success(`已开通 ${account.name}，首次登录须改密`)
    newAdmin.name = ''
    newAdmin.role = 'viewer'
  } catch (error) {
    ElMessage.error(error.message)
  } finally {
    newAdmin.initialPassword = ''
    newAdmin.currentPassword = ''
    creating.value = false
  }
}

async function save() {
  if (saving.value) return
  saving.value = true
  try {
    await request('password', form)
    form.currentPassword = ''
    form.newPassword = ''
    form.confirmPassword = ''
    mustChangePassword.value = false
    ElMessage.success('管理员密码已更新')
    await navigateTo(homePath.value)
  } catch (error) {
    ElMessage.error(error.message)
  } finally {
    saving.value = false
  }
}
</script>
