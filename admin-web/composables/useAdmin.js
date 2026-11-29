export function useAdmin() {
  const token = useState('adminToken', () => import.meta.client ? sessionStorage.getItem('adminToken') || '' : '')
  const name = useState('adminName', () => import.meta.client ? sessionStorage.getItem('adminName') || '' : '')
  const mustChangePassword = useState('adminMustChangePassword', () => import.meta.client && sessionStorage.getItem('adminMustChangePassword') === '1')
  const request = async (path, fields) => {
    const headers = { 'X-Admin-Token': token.value }
    const options = { method: fields ? 'POST' : 'GET', headers }
    if (fields) options.body = new URLSearchParams({ ...fields, csrf: token.value })
    const response = await fetch(`/admin/api/${path}`, options)
    const result = await response.json()
    if (response.status === 401) { token.value = ''; name.value = ''; mustChangePassword.value = false; sessionStorage.removeItem('adminToken'); sessionStorage.removeItem('adminName'); sessionStorage.removeItem('adminMustChangePassword'); await navigateTo('/'); throw new Error(result.msg) }
    if (result.code === 428) { mustChangePassword.value = true; sessionStorage.setItem('adminMustChangePassword', '1'); await navigateTo('/security'); throw new Error(result.msg) }
    if (result.code !== 1) throw new Error(result.msg || '请求失败')
    return result.data
  }
  return { token, name, mustChangePassword, request }
}
