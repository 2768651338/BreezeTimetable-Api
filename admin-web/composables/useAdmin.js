export function useAdmin() {
  const csrf = useState('adminCsrf', () => '')
  const role = useState('adminRole', () => '')
  const name = useState('adminName', () => '')
  const mustChangePassword = useState('adminMustChangePassword', () => false)
  const request = async (path, fields) => {
    const isLogin = path === 'login'
    if (fields && !isLogin && !csrf.value) await restoreSession()
    const options = { method: fields ? 'POST' : 'GET' }
    if (fields) options.body = new URLSearchParams(isLogin ? fields : { ...fields, csrf: csrf.value })
    let response
    try {
      response = await fetch(`/admin/api/${path}`, options)
    } catch {
      throw new Error('暂时无法连接服务，请检查网络后重试')
    }
    const requestId = response.headers.get('x-request-id') || ''
    const errorFor = (message) => new Error(/^[a-zA-Z0-9-]{16,64}$/.test(requestId)
      ? `${message}（请求编号 ${requestId}）` : message)
    if (response.status === 401 && !isLogin) {
      clearSession()
      await navigateTo('/')
      throw errorFor('登录已失效，请重新登录')
    }
    if (response.status === 429 || response.status === 503) {
      const retryAfter = response.headers.get('retry-after') || ''
      const seconds = /^\d{1,9}$/.test(retryAfter) ? Number(retryAfter) : 0
      if (seconds > 0) throw errorFor(`服务暂时繁忙，请在 ${seconds} 秒后重试`)
    }
    // 服务端异常路径可能回空 body（历史上存配置只发 200 空响应），
    // 直接 response.json() 会抛 "Unexpected end of JSON input"，
    // 用户只看到一个浏览器内部报错。这里换成能对症的提示。
    let raw
    try {
      raw = await response.text()
    } catch {
      throw errorFor('连接中断，未能读取完整响应，请刷新页面确认操作结果')
    }
    let result
    try {
      result = raw ? JSON.parse(raw) : null
    } catch {
      throw errorFor(`服务端返回了无法解析的内容（HTTP ${response.status}）`)
    }
    if (!result) {
      throw errorFor(`服务端没有返回内容（HTTP ${response.status}），请稍后重试`)
    }
    if (result.code === 428) { mustChangePassword.value = true; await navigateTo('/security'); throw errorFor(result.msg || '请先更新密码') }
    if (!response.ok || result.code !== 1) throw errorFor(result.msg || '请求失败')
    return result.data
  }
  function setSession(profile) {
    csrf.value = profile.csrf
    name.value = profile.name
    role.value = profile.role
    mustChangePassword.value = profile.mustChangePassword === true
    sessionStorage.removeItem('adminToken')
    sessionStorage.removeItem('adminName')
    sessionStorage.removeItem('adminMustChangePassword')
  }
  function clearSession() { setSession({ csrf: '', name: '', role: '' }); sessionStorage.removeItem('adminTabs') }
  async function restoreSession() { setSession(await request('session')) }
  const homePath = computed(() => canOpen('/dashboard') ? '/dashboard' : '/security')
  function canOpen(path) {
    if (!csrf.value) return false
    if (path === '/security') return true
    if (mustChangePassword.value) return false
    if (role.value === 'owner') return true
    if (path === '/dashboard') return ['viewer', 'operator', 'integrations'].includes(role.value)
    if (path === '/integrations') return role.value === 'integrations'
    return role.value === 'operator' && ['/users', '/backups', '/shares'].includes(path)
  }
  return { csrf, name, mustChangePassword, request, setSession, clearSession, restoreSession, homePath, canOpen, role }
}
