<template>
  <div class="login">
    <section class="login-content">
      <h1><span>晚风课表</span>管理后台</h1>
      <p class="login-sub">课程与考试数据管理面板</p>
      <el-input v-model="name" placeholder="管理员账号" aria-label="管理员账号" autocomplete="username" size="large" @keyup.enter="login" />
      <el-input v-model="password" placeholder="登录密码" aria-label="登录密码" autocomplete="current-password" show-password type="password" size="large" @keyup.enter="login" />
      <p class="login-error" role="alert">{{ error }}</p>
      <el-button type="danger" size="large" :loading="loading" @click="login">登录并进入</el-button>
    </section>
  </div>
</template>
<script setup>
definePageMeta({ layout: false })

const { request, setSession, homePath } = useAdmin()
const name = ref('admin')
const password = ref('')
const error = ref('')
const loading = ref(false)
async function login() {
  if (loading.value) return
  error.value = ''
  loading.value = true
  try {
    const profile = await request('login', { name: name.value, password: password.value, sessionMode: 'cookie' })
    setSession(profile)
    await navigateTo(homePath.value)
  } catch (e) { error.value = e.message || '登录失败，请检查网络' }
  finally { loading.value = false }
}
</script>
