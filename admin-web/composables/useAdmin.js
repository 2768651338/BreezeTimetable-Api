export function useAdmin() {
  const token = useState('adminToken', () => import.meta.client ? sessionStorage.getItem('adminToken') || '' : '')
  const name = useState('adminName', () => import.meta.client ? sessionStorage.getItem('adminName') || '' : '')
  const mustChangePassword = useState('adminMustChangePassword', () => import.meta.client && sessionStorage.getItem('adminMustChangePassword') === '1')
  const request = async (path, fields) => {
    const headers = { 'X-Admin-Token': token.value }
    const options = { method: fields ? 'POST' : 'GET', headers }
    if (fields) options.body = new URLSearchParams({ ...fields, csrf: token.value })
    const response = await fetch(`/admin/api/${path}`, options)
    // 服务端异常路径可能回空 body（历史上存配置只发 200 空响应），
    // 直接 response.json() 会抛 "Unexpected end of JSON input"，
    // 用户只看到一个浏览器内部报错。这里换成能对症的提示。
    const raw = await response.text()
    let result
    try {
      result = raw ? JSON.parse(raw) : null
    } catch {
      throw new Error(`服务端返回了无法解析的内容（HTTP ${response.status}）`)
    }
    if (!result) {
      throw new Error(`服务端没有返回内容（HTTP ${response.status}），请检查后端是否正常运行`)
    }
    if (response.status === 401) { token.value = ''; name.value = ''; mustChangePassword.value = false; sessionStorage.removeItem('adminToken'); sessionStorage.removeItem('adminName'); sessionStorage.removeItem('adminMustChangePassword'); await navigateTo('/'); throw new Error(result.msg) }
    if (result.code === 428) { mustChangePassword.value = true; sessionStorage.setItem('adminMustChangePassword', '1'); await navigateTo('/security'); throw new Error(result.msg) }
    if (result.code !== 1) throw new Error(result.msg || '请求失败')
    return result.data
  }
  return { token, name, mustChangePassword, request }
}
