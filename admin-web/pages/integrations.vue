<template>
  <section class="data-box">
    <div class="page-title">
      <h3>集成配置</h3>
      <p>短信、一键登录、云枢校园、消息推送、邮箱发信与 AI 解析的服务连接配置。密钥只写入不回显，保存后立即对 App 生效；未配置的能力客户端不会显示入口，也不会假装成功。</p>
    </div>
    <div class="status-row">
      <span v-for="item in capabilities" :key="item.key" class="status-chip" :class="item.on ? 'ok' : 'off'">
        {{ item.label }} · {{ item.on ? '已配置' : '未配置' }}
      </span>
      <span class="status-hint">当前生效来源：后台配置优先，其次环境变量</span>
    </div>

    <el-tabs v-model="tab" class="config-tabs">
      <!-- ---------- 短信 ---------- -->
      <el-tab-pane label="短信验证码" name="sms">
        <el-form class="page-form" v-loading="loading" @submit.prevent="save('sms')">
          <div class="field-grid">
            <el-form-item>
              <p class="form-label">服务商<span>切换后只显示它需要的字段</span></p>
              <el-select v-model="sms.provider" placeholder="选择服务商">
                <el-option label="螺丝帽 luosimao" value="luosimao" />
                <el-option label="赛邮 submail" value="submail" />
                <el-option label="阿里云短信 aliyun" value="aliyun" />
                <el-option label="uniCloud 云函数 unicloud" value="unicloud" />
                <el-option label="自建接口 custom" value="custom" />
              </el-select>
            </el-form-item>
            <el-form-item>
              <p class="form-label">接口地址<span>自动填默认地址，必须 https://</span></p>
              <el-input v-model="sms.baseUrl" :placeholder="sms.provider === 'custom' ? '自建接口需自行填写' : '切换服务商时自动填入'" maxlength="2048" />
            </el-form-item>
            <el-form-item v-if="smsFields.appId">
              <p class="form-label">AppID<span>赛邮控制台的应用 AppID</span></p>
              <el-input v-model="sms.appId" maxlength="200" autocomplete="off" />
            </el-form-item>
            <el-form-item v-if="smsFields.appKey">
              <p class="form-label">AccessKeyId<span>阿里云 RAM 用户 AccessKey ID</span></p>
              <el-input v-model="sms.appKey" maxlength="200" autocomplete="off" />
            </el-form-item>
            <el-form-item class="wide">
              <p class="form-label">
                {{ smsFields.secretLabel }}<span>{{ state.sms.appSecretSet ? '已设置 ' + state.sms.appSecretMasked + '，留空表示保持不变' : '尚未设置' }}</span>
              </p>
              <el-input v-model="sms.appSecret" type="password" show-password autocomplete="off"
                :placeholder="state.sms.appSecretSet ? '留空保持不变' : smsFields.secretPlaceholder" maxlength="1024" />
              <el-checkbox v-if="state.sms.appSecretSet" v-model="clear.sms" class="clear-key">清除已保存的密钥</el-checkbox>
              <!-- 通道说明挂在密钥框下方整行铺开：塞进 260px 的格子里会被折成七八行，把相邻格子顶得高低不齐。 -->
              <p v-if="smsFields.hint" class="form-hint">{{ smsFields.hint }}</p>
            </el-form-item>
          </div>
          <div v-if="smsFields.signName || smsFields.templateId" class="field-grid">
            <el-form-item v-if="smsFields.signName">
              <p class="form-label">{{ smsFields.signNameLabel }}<span>{{ smsFields.signNameHint }}</span></p>
              <el-input v-model="sms.signName" maxlength="100" />
            </el-form-item>
            <el-form-item v-if="smsFields.templateId">
              <p class="form-label">{{ smsFields.templateIdLabel }}<span>{{ smsFields.templateIdHint }}</span></p>
              <el-input v-model="sms.templateId" maxlength="100" />
            </el-form-item>
          </div>
          <el-form-item v-if="smsFields.templateParam">
            <p class="form-label">{{ smsFields.templateLabel }}<span>必须包含 {code} 占位符，可用 {minutes}</span></p>
            <el-input v-model="sms.templateParam" type="textarea" :rows="3" maxlength="4000" />
          </el-form-item>
          <div class="field-grid">
            <el-form-item>
              <p class="form-label">验证码位数<span>4 至 8</span></p>
              <el-input v-model="sms.codeLength" type="number" min="4" max="8" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">有效期<span>分钟，1 至 30</span></p>
              <el-input v-model="sms.ttlMinutes" type="number" min="1" max="30" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">重发间隔<span>秒，10 至 600</span></p>
              <el-input v-model="sms.resendSeconds" type="number" min="10" max="600" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">请求超时<span>秒，3 至 60</span></p>
              <el-input v-model="sms.timeoutSeconds" type="number" min="3" max="60" />
            </el-form-item>
          </div>
          <el-form-item><el-checkbox v-model="sms.enabled">启用短信验证码登录</el-checkbox></el-form-item>
          <el-alert v-if="error.sms" :title="error.sms" type="error" :closable="false" show-icon class="form-error" />
          <div class="form-actions">
            <el-button type="primary" native-type="submit" :loading="saving.sms">保存配置</el-button>
            <el-input v-model="testPhone" placeholder="测试手机号" maxlength="32" class="test-input" />
            <el-button :loading="testing.sms" @click="testSms">发送测试短信</el-button>
          </div>
        </el-form>
      </el-tab-pane>

      <!-- ---------- 一键登录 ---------- -->
      <el-tab-pane label="本机号码登录" name="uniVerify">
        <el-form class="page-form" v-loading="loading" @submit.prevent="save('uniVerify')">
          <el-form-item>
            <p class="form-label">服务端协议<span>决定请求体与签名内容，选错会一直报签名校验失败</span></p>
            <el-select v-model="uniVerify.protocol" placeholder="选择协议">
              <el-option label="uniCloud 云函数 unicloud（推荐）" value="unicloud" />
              <el-option label="自建网关 gateway" value="gateway" />
            </el-select>
          </el-form-item>
          <el-form-item>
            <p class="form-label">校验接口地址<span>自动填默认地址，必须 https://</span></p>
            <el-input v-model="uniVerify.verifyUrl" :placeholder="uniVerify.protocol === 'gateway' ? '自建网关需自行填写' : '切换协议时自动填入'" maxlength="2048" />
          </el-form-item>
          <div class="field-grid">
            <el-form-item v-if="uniVerifyFields.appId">
              <p class="form-label">AppID<span>univerify 控制台的 AppID</span></p>
              <el-input v-model="uniVerify.appId" maxlength="200" autocomplete="off" />
            </el-form-item>
            <el-form-item v-if="uniVerifyFields.appKey">
              <p class="form-label">AppKey<span>与 AppID 成对，用于网关签名</span></p>
              <el-input v-model="uniVerify.appKey" maxlength="200" autocomplete="off" />
            </el-form-item>
          </div>
          <el-form-item>
            <p class="form-label">
              {{ uniVerifyFields.secretLabel }}<span>{{ state.uniVerify.appSecretSet ? '已设置 ' + state.uniVerify.appSecretMasked + '，留空表示保持不变' : '尚未设置' }}</span>
            </p>
            <el-input v-model="uniVerify.appSecret" type="password" show-password autocomplete="off"
              :placeholder="state.uniVerify.appSecretSet ? '留空保持不变' : uniVerifyFields.secretPlaceholder" maxlength="1024" />
            <el-checkbox v-if="state.uniVerify.appSecretSet" v-model="clear.uniVerify" class="clear-key">清除已保存的密钥</el-checkbox>
            <p v-if="uniVerifyFields.hint" class="form-hint">{{ uniVerifyFields.hint }}</p>
          </el-form-item>
          <el-form-item><el-checkbox v-model="uniVerify.enabled">启用本机号码登录</el-checkbox></el-form-item>
          <el-alert v-if="error.uniVerify" :title="error.uniVerify" type="error" :closable="false" show-icon class="form-error" />
          <el-button type="primary" native-type="submit" :loading="saving.uniVerify">保存配置</el-button>
        </el-form>
      </el-tab-pane>

      <!-- ---------- 云枢校园 ---------- -->
      <el-tab-pane label="云枢校园" name="campus">
        <el-form class="page-form" v-loading="loading" @submit.prevent="save('campus')">
          <el-form-item>
            <p class="form-label">服务地址<span>教务导入与校园身份授权的后端入口，必须 https://</span></p>
            <el-input v-model="campus.baseUrl" placeholder="https://api.example.com" maxlength="2048" />
          </el-form-item>
          <el-form-item><el-checkbox v-model="campus.enabled">启用云枢校园入口</el-checkbox></el-form-item>
          <el-alert v-if="error.campus" :title="error.campus" type="error" :closable="false" show-icon class="form-error" />
          <el-button type="primary" native-type="submit" :loading="saving.campus">保存配置</el-button>
        </el-form>
      </el-tab-pane>

      <!-- ---------- 推送 ---------- -->
      <el-tab-pane label="消息推送" name="push">
        <el-form class="page-form" v-loading="loading" @submit.prevent="save('push')">
          <div class="field-grid">
            <el-form-item>
              <p class="form-label">推送 AppID</p>
              <el-input v-model="push.appId" maxlength="200" autocomplete="off" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">推送 AppKey</p>
              <el-input v-model="push.appKey" maxlength="200" autocomplete="off" />
            </el-form-item>
          </div>
          <el-form-item>
            <p class="form-label">
              MasterSecret<span>{{ state.push.masterSecretSet ? '已设置 ' + state.push.masterSecretMasked + '，留空表示保持不变' : '尚未设置' }}</span>
            </p>
            <el-input v-model="push.masterSecret" type="password" show-password autocomplete="off"
              :placeholder="state.push.masterSecretSet ? '留空保持不变' : '请输入 MasterSecret'" maxlength="1024" />
            <el-checkbox v-if="state.push.masterSecretSet" v-model="clear.push" class="clear-key">清除已保存的密钥</el-checkbox>
          </el-form-item>
          <el-form-item><el-checkbox v-model="push.enabled">启用课程提醒推送</el-checkbox></el-form-item>
          <el-alert v-if="error.push" :title="error.push" type="error" :closable="false" show-icon class="form-error" />
          <el-button type="primary" native-type="submit" :loading="saving.push">保存配置</el-button>
        </el-form>
      </el-tab-pane>

      <!-- ---------- 邮箱 ---------- -->
      <el-tab-pane label="邮箱发信" name="mail">
        <el-form class="page-form" v-loading="loading" @submit.prevent="save('mail')">
          <div class="field-grid">
            <el-form-item>
              <p class="form-label">发信方式<span>SMTP 直连，或交给自建 HTTP 接口</span></p>
              <el-select v-model="mail.provider" placeholder="选择发信方式">
                <el-option label="SMTP 直连" value="smtp" />
                <el-option label="自建接口 custom" value="custom" />
              </el-select>
            </el-form-item>
            <el-form-item v-if="mailFields.host">
              <p class="form-label">服务器地址<span>例如 smtp.qq.com</span></p>
              <el-input v-model="mail.host" maxlength="255" autocomplete="off" />
            </el-form-item>
            <el-form-item v-if="mailFields.port">
              <p class="form-label">端口<span>SSL 常用 465</span></p>
              <el-input v-model="mail.port" type="number" min="1" max="65535" />
            </el-form-item>
            <el-form-item v-if="mailFields.username">
              <p class="form-label">账号<span>通常是完整邮箱地址</span></p>
              <el-input v-model="mail.username" maxlength="320" autocomplete="off" />
            </el-form-item>
            <el-form-item v-if="mailFields.secure">
              <p class="form-label">加密</p>
              <el-checkbox v-model="mail.secure" class="secure-check">使用 SSL 直连（465）</el-checkbox>
            </el-form-item>
            <el-form-item v-if="mailFields.password">
              <p class="form-label">
                密码或授权码<span>{{ state.mail.passwordSet ? '已设置 ' + state.mail.passwordMasked + '，留空表示保持不变' : '尚未设置' }}</span>
              </p>
              <el-input v-model="mail.password" type="password" show-password autocomplete="off"
                :placeholder="state.mail.passwordSet ? '留空保持不变' : '请输入邮箱密码或授权码'" maxlength="1024" />
              <el-checkbox v-if="state.mail.passwordSet" v-model="clear.mail" class="clear-key">清除已保存的密码</el-checkbox>
            </el-form-item>
            <el-form-item v-if="mailFields.baseUrl">
              <p class="form-label">自建接口地址<span>接收 to/subject/text/from 的表单 POST，必须 https://</span></p>
              <el-input v-model="mail.baseUrl" placeholder="https://api.example.com/mail/send" maxlength="2048" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">发件邮箱<span>留空则使用账号</span></p>
              <el-input v-model="mail.from" maxlength="320" placeholder="noreply@example.com" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">发件人名称<span>显示在收件人邮箱里</span></p>
              <el-input v-model="mail.fromName" maxlength="100" />
            </el-form-item>
          </div>
          <div class="field-grid">
            <el-form-item>
              <p class="form-label">验证码位数<span>4 至 8</span></p>
              <el-input v-model="mail.codeLength" type="number" min="4" max="8" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">有效期<span>分钟，1 至 30</span></p>
              <el-input v-model="mail.ttlMinutes" type="number" min="1" max="30" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">重发间隔<span>秒，10 至 600</span></p>
              <el-input v-model="mail.resendSeconds" type="number" min="10" max="600" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">请求超时<span>秒，3 至 60</span></p>
              <el-input v-model="mail.timeoutSeconds" type="number" min="3" max="60" />
            </el-form-item>
          </div>
          <el-form-item><el-checkbox v-model="mail.enabled">允许用户绑定邮箱（关闭后 App 不显示入口）</el-checkbox></el-form-item>
          <el-alert v-if="error.mail" :title="error.mail" type="error" :closable="false" show-icon class="form-error" />
          <div class="form-actions">
            <el-button type="primary" native-type="submit" :loading="saving.mail">保存配置</el-button>
            <el-input v-model="testEmail" placeholder="测试收件邮箱" maxlength="320" class="test-input" />
            <el-button :loading="testing.mail" @click="testMail">发送测试邮件</el-button>
          </div>
        </el-form>
      </el-tab-pane>

      <!-- ---------- AI 解析 ---------- -->
      <el-tab-pane label="AI 解析" name="ai">
        <el-form class="page-form" v-loading="loading" @submit.prevent="save('ai')">
          <el-form-item>
            <p class="form-label">模型服务地址<span>OpenAI 兼容接口，必须以 https:// 开头</span></p>
            <el-input v-model="ai.baseUrl" placeholder="https://api.openai.com/v1" maxlength="2048" />
          </el-form-item>
          <el-form-item>
            <p class="form-label">模型名称<span>例如 gpt-4o-mini、deepseek-chat</span></p>
            <el-input v-model="ai.model" placeholder="gpt-4o-mini" maxlength="200" />
          </el-form-item>
          <el-form-item>
            <p class="form-label">API 密钥<span>{{ state.ai.apiKeySet ? '已设置 ' + state.ai.apiKeyMasked + '，留空表示保持不变' : '尚未设置' }}</span></p>
            <el-input v-model="ai.apiKey" type="password" show-password autocomplete="off"
              :placeholder="state.ai.apiKeySet ? '留空保持不变' : '请输入 API 密钥'" maxlength="1024" />
            <el-checkbox v-if="state.ai.apiKeySet" v-model="clear.ai" class="clear-key">清除已保存的密钥</el-checkbox>
          </el-form-item>
          <div class="field-grid">
            <el-form-item>
              <p class="form-label">单次调用超时<span>10 至 120 秒</span></p>
              <el-input v-model="ai.timeoutSeconds" type="number" min="10" max="120" />
            </el-form-item>
            <el-form-item>
              <p class="form-label">单次输入上限<span>32 KiB 至 1 MiB，按 UTF-8 字节</span></p>
              <el-input v-model="ai.maxInputBytes" type="number" min="32768" max="1048576" step="1024" />
            </el-form-item>
          </div>
          <el-form-item><el-checkbox v-model="ai.enabled">启用 AI 解析</el-checkbox></el-form-item>
          <el-alert v-if="error.ai" :title="error.ai" type="error" :closable="false" show-icon class="form-error" />
          <el-button type="primary" native-type="submit" :loading="saving.ai">保存配置</el-button>
        </el-form>
        <div class="usage-box">
          <h4>近 7 天解析用量</h4>
          <p class="usage-line">累计 <strong>{{ usage.total }}</strong> 次，成功 <strong>{{ usage.ok }}</strong> 次，近 7 天 <strong>{{ usage.recent }}</strong> 次。</p>
          <p class="usage-note">只统计次数与结果，不记录任何课表原文或个人课程内容。</p>
        </div>
      </el-tab-pane>
    </el-tabs>
  </section>
</template>
<script setup>
import { ElMessage } from 'element-plus'

definePageMeta({ layout: 'default' })
const { request } = useAdmin()
const loading = ref(true)
const tab = ref('sms')
const testPhone = ref('')
const testEmail = ref('')
const usage = reactive({ total: 0, ok: 0, recent: 0 })
/** 每个分段独立的空态，任何一段的保存/报错都不污染其它段。 */
const state = reactive({
  ai: { configured: false, source: 'none', apiKeySet: false, apiKeyMasked: '' },
  sms: { configured: false, source: 'none', appSecretSet: false, appSecretMasked: '', providerUrls: {} },
  uniVerify: { configured: false, source: 'none', appSecretSet: false, appSecretMasked: '', protocolUrls: {} },
  campus: { configured: false, source: 'none' },
  push: { configured: false, source: 'none', masterSecretSet: false, masterSecretMasked: '' },
  mail: { configured: false, source: 'none', passwordSet: false, passwordMasked: '' }
})
const error = reactive({ ai: '', sms: '', uniVerify: '', campus: '', push: '', mail: '' })
const saving = reactive({ ai: false, sms: false, uniVerify: false, campus: false, push: false, mail: false })
const testing = reactive({ sms: false, mail: false })
const clear = reactive({ ai: false, sms: false, uniVerify: false, push: false, mail: false })
const ai = reactive({ baseUrl: '', model: '', apiKey: '', timeoutSeconds: '60', maxInputBytes: '262144', enabled: true })
const sms = reactive({ provider: 'luosimao', baseUrl: '', appId: '', appKey: '', appSecret: '', signName: '', templateId: '', templateParam: '', codeLength: '6', ttlMinutes: '5', resendSeconds: '60', timeoutSeconds: '15', enabled: true })
const uniVerify = reactive({ protocol: 'unicloud', verifyUrl: '', appId: '', appKey: '', appSecret: '', enabled: true })
const campus = reactive({ baseUrl: '', enabled: true })
const push = reactive({ appId: '', appKey: '', masterSecret: '', enabled: true })
const mail = reactive({ provider: 'smtp', host: '', port: '465', secure: true, username: '', password: '', from: '', fromName: '晚风课表', baseUrl: '', codeLength: '6', ttlMinutes: '5', resendSeconds: '60', timeoutSeconds: '15', enabled: true })

const capabilities = computed(() => [
  { key: 'sms', label: '短信登录', on: state.sms.configured },
  { key: 'uniVerify', label: '本机号码登录', on: state.uniVerify.configured },
  { key: 'campus', label: '云枢校园', on: state.campus.configured },
  { key: 'push', label: '消息推送', on: state.push.configured },
  { key: 'mail', label: '邮箱发信', on: state.mail.configured },
  { key: 'ai', label: 'AI 课表解析', on: state.ai.configured }
])

/**
 * 每个服务商真正会读取的字段。
 *
 * 以前所有输入框常驻，选 uniCloud 也会看到阿里云才用的 AccessKeyId 和签名，
 * 用户按提示填了它们反而不生效——后端 buildSmsRequest() 对 uniCloud 只读
 * baseUrl / appSecret / templateId。这里按 provider 精确开闸，未用到的字段直接不渲染。
 */
const SMS_FIELDS = {
  // 螺丝帽：Basic api:key-<appSecret> + 表单 message，模板内容自带默认值。
  luosimao: {
    appId: false, appKey: false, signName: false, templateId: false,
    templateParam: true, templateLabel: '短信模板内容',
    secretLabel: 'API KEY', secretPlaceholder: '螺丝帽控制台的 API KEY',
    hint: '螺丝帽只需 API KEY 与模板内容，接口地址保持默认即可。'
  },
  // 赛邮：应用 AppID + 密钥 md5 签名，正文来自模板内容。
  submail: {
    appId: true, appKey: false, signName: false, templateId: false,
    templateParam: true, templateLabel: '短信正文',
    secretLabel: 'APP KEY', secretPlaceholder: '赛邮控制台的应用 APP KEY',
    hint: '赛邮用 AppID + APP KEY 生成 md5 签名，短信正文填在模板内容里。'
  },
  // 阿里云：AccessKeyId + Secret，签名与模板 CODE 必填，模板变量固定为 {"code":...}。
  aliyun: {
    appId: false, appKey: true, signName: true, templateId: true,
    templateParam: false, templateLabel: '',
    signNameLabel: '短信签名', signNameHint: '阿里云控制台审核通过的签名',
    templateIdLabel: '模板 CODE', templateIdHint: '形如 SMS_123456789',
    secretLabel: 'AccessKeySecret', secretPlaceholder: '阿里云 RAM 用户的 AccessKey Secret',
    hint: '阿里云短信只需要 AccessKeyId / AccessKeySecret、短信签名与模板 CODE。'
  },
  // uniCloud：云函数 URL 化，只要端点、SIGN_SECRET 与数字模板 ID。
  unicloud: {
    appId: false, appKey: false, signName: false, templateId: true,
    templateParam: false, templateLabel: '',
    templateIdLabel: '模板 ID', templateIdHint: 'DCloud 控制台里的数字模板 ID',
    secretLabel: 'SIGN_SECRET', secretPlaceholder: '云函数里的 SIGN_SECRET',
    hint: 'uniCloud 走云函数 URL 化：接口地址填云函数 HTTPS 端点，模板 ID 填 DCloud 控制台的数字模板 ID，密钥填云函数里的 SIGN_SECRET（不是 DCloud 的 smsKey）。DCloud 的 appid / smsKey / smsSecret 配在云函数环境变量里，不填在本页。签名规则为 HMAC-SHA256(密钥, 手机号+模板ID+时间戳)。'
  },
  // 自建网关：只要端点，签名与模板正文由自己的接口解释。
  custom: {
    appId: false, appKey: false, signName: true, templateId: false,
    templateParam: true, templateLabel: '短信模板内容',
    signNameLabel: '短信签名', signNameHint: '作为 signName 交给你的接口',
    secretLabel: '网关密钥', secretPlaceholder: '自建接口可留空',
    hint: '自建接口按表单 POST phone / code / template / signName，接口地址必须自己填写。'
  }
}
const smsFields = computed(() => SMS_FIELDS[sms.provider] || SMS_FIELDS.luosimao)

/**
 * 一键登录按协议开闸：
 * - unicloud：云函数里已固定 appid/appKey，本机只给端点 + SIGN_SECRET；
 *   签名 = HMAC-SHA256(SIGN_SECRET, access_token+openid+时间戳)。
 * - gateway：自建网关自己校验，需要 AppID + AppKey + AppSecret，
 *   签名 = HMAC-SHA256(AppSecret, AppID\nAppKey\n时间戳\nopenid)。
 */
const UNI_VERIFY_FIELDS = {
  unicloud: {
    appId: false, appKey: false,
    secretLabel: 'SIGN_SECRET', secretPlaceholder: '云函数里的 SIGN_SECRET',
    hint: '云函数协议只需接口地址与签名密钥：地址填 univerify-login 的 HTTPS 端点，密钥填云函数里的 SIGN_SECRET。AppID / AppKey 由云函数内部固定，这里留空即可。签名规则为 HMAC-SHA256(SIGN_SECRET, access_token+openid+时间戳)。'
  },
  gateway: {
    appId: true, appKey: true,
    secretLabel: 'AppSecret', secretPlaceholder: '自建网关的 AppSecret',
    hint: '自建网关需要 AppID、AppKey 与 AppSecret 三件套，签名规则为 HMAC-SHA256(AppSecret, AppID + 换行 + AppKey + 换行 + 时间戳 + 换行 + openid)。'
  }
}
const uniVerifyFields = computed(() => UNI_VERIFY_FIELDS[uniVerify.protocol] || UNI_VERIFY_FIELDS.unicloud)

/** SMTP 需要服务器/端口/账号/密码；自建接口只读地址与发件人。 */
const mailFields = computed(() => (
  mail.provider === 'custom'
    ? { host: false, port: false, username: false, secure: false, password: false, baseUrl: true }
    : { host: true, port: true, username: true, secure: true, password: true, baseUrl: false }
))

/**
 * 切换服务商/协议时自动带出默认地址。
 * 只在「地址为空」或「地址仍是上一通道的默认值」时覆盖，用户自己填的地址不会被冲掉。
 */
function fillDefaultUrl(form, urlKey, urls, from, to) {
  const current = String(form[urlKey] || '').trim()
  const previousDefault = String(urls?.[from] || '').trim()
  if (current && current !== previousDefault) return false
  form[urlKey] = String(urls?.[to] || '')
  return true
}

// 加载远端配置期间不联动，否则 watch 会抢在 fill() 赋值之前塞默认值。
let filling = false
watch(() => sms.provider, (to, from) => {
  if (!filling) fillDefaultUrl(sms, 'baseUrl', state.sms.providerUrls, from, to)
})
watch(() => uniVerify.protocol, (to, from) => {
  if (!filling) fillDefaultUrl(uniVerify, 'verifyUrl', state.uniVerify.protocolUrls, from, to)
})

const minutes = (ms) => String(Math.max(1, Math.round((Number(ms) || 300000) / 60000)))
const seconds = (ms) => String(Math.max(3, Math.round((Number(ms) || 15000) / 1000)))

function fill(data) {
  filling = true
  Object.assign(state.ai, data.ai); Object.assign(state.sms, data.sms)
  Object.assign(state.uniVerify, data.uniVerify); Object.assign(state.campus, data.campus)
  Object.assign(state.push, data.push); Object.assign(state.mail, data.mail)
  Object.assign(usage, data.usage || { total: 0, ok: 0, recent: 0 })
  ai.baseUrl = data.ai.baseUrl || ''; ai.model = data.ai.model || ''
  ai.timeoutSeconds = seconds(data.ai.timeoutMs); ai.maxInputBytes = String(data.ai.maxInputBytes || 262144)
  ai.enabled = data.ai.configured || data.ai.source === 'none'
  sms.provider = data.sms.provider || 'luosimao'; sms.baseUrl = data.sms.baseUrl || ''
  sms.appId = data.sms.appId || ''; sms.appKey = data.sms.appKey || ''; sms.signName = data.sms.signName || ''
  sms.templateId = data.sms.templateId || ''; sms.templateParam = data.sms.templateParam || ''
  sms.codeLength = String(data.sms.codeLength || 6); sms.ttlMinutes = minutes(data.sms.ttlMs)
  sms.resendSeconds = String(data.sms.resendSeconds || 60); sms.timeoutSeconds = seconds(data.sms.timeoutMs)
  sms.enabled = data.sms.enabled !== false
  uniVerify.protocol = data.uniVerify.protocol === 'unicloud' ? 'unicloud' : 'gateway'
  uniVerify.verifyUrl = data.uniVerify.verifyUrl || ''; uniVerify.appId = data.uniVerify.appId || ''
  uniVerify.appKey = data.uniVerify.appKey || ''; uniVerify.enabled = data.uniVerify.enabled !== false
  campus.baseUrl = data.campus.baseUrl || ''; campus.enabled = data.campus.enabled !== false
  push.appId = data.push.appId || ''; push.appKey = data.push.appKey || ''; push.enabled = data.push.enabled !== false
  mail.provider = data.mail.provider || 'smtp'; mail.host = data.mail.host || ''
  mail.port = String(data.mail.port || 465); mail.secure = data.mail.secure !== false
  mail.username = data.mail.username || ''; mail.from = data.mail.from || ''
  mail.fromName = data.mail.fromName || '晚风课表'; mail.baseUrl = data.mail.baseUrl || ''
  mail.codeLength = String(data.mail.codeLength || 6); mail.ttlMinutes = minutes(data.mail.ttlMs)
  mail.resendSeconds = String(data.mail.resendSeconds || 60); mail.timeoutSeconds = seconds(data.mail.timeoutMs)
  mail.enabled = data.mail.enabled !== false
  // 等 watch 的回调都跑完再放开，避免同一 tick 内被覆盖。
  nextTick(() => { filling = false })
}

async function reload() {
  const data = await request('integrations')
  fill(data)
}

onMounted(async () => {
  try { await reload() } catch (e) { error.sms = e.message } finally { loading.value = false }
})

/** 前端先做同样的边界校验：后端会再校验一遍，这里只为让错误提示落到对应分段。 */
function check(section) {
  const num = (value, min, max, label) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new Error(`${label}须为 ${min} 至 ${max}`)
    return parsed
  }
  if (section === 'ai') {
    num(ai.timeoutSeconds, 10, 120, '超时')
    num(ai.maxInputBytes, 32768, 1048576, '输入上限')
    if (ai.model.trim() && !ai.baseUrl.trim()) throw new Error('请先填写模型服务地址')
  }
  if (section === 'sms') {
    num(sms.codeLength, 4, 8, '验证码位数')
    num(sms.ttlMinutes, 1, 30, '有效期')
    num(sms.resendSeconds, 10, 600, '重发间隔')
    num(sms.timeoutSeconds, 3, 60, '请求超时')
    if (smsFields.value.templateParam) {
      if (sms.templateParam.trim() && !sms.templateParam.includes('{code}')) throw new Error('模板内容须包含 {code} 占位符')
    }
    // 与后端 resolveSmsSettings() 的 required 判定保持一致：
    // 这些字段缺一个就不会 configured，保存成功但发不出去，只在发送时才报错。
    const need = (value, label) => { if (!String(value || '').trim()) throw new Error(`请填写${label}`) }
    const secretReady = state.sms.appSecretSet || sms.appSecret.trim()
    if (sms.provider === 'aliyun') {
      need(sms.appKey, 'AccessKeyId'); need(sms.signName, '短信签名'); need(sms.templateId, '模板 CODE')
      if (!secretReady) throw new Error('请填写 AccessKeySecret')
    }
    if (sms.provider === 'submail') {
      need(sms.appId, '应用 AppID'); need(sms.templateParam, '短信正文')
      if (!secretReady) throw new Error('请填写 APP KEY')
    }
    if (sms.provider === 'unicloud') {
      need(sms.baseUrl, '云函数接口地址'); need(sms.templateId, '模板 ID')
      if (!secretReady) throw new Error('请填写 SIGN_SECRET')
    }
    if (sms.provider === 'custom') need(sms.baseUrl, '自建接口地址')
    if (sms.provider === 'luosimao' && !secretReady) throw new Error('请填写 API KEY')
  }
  if (section === 'uniVerify') {
    const need = (value, label) => { if (!String(value || '').trim()) throw new Error(`请填写${label}`) }
    need(uniVerify.verifyUrl, '校验接口地址')
    if (uniVerify.protocol === 'gateway') { need(uniVerify.appId, 'AppID'); need(uniVerify.appKey, 'AppKey') }
    if (!(state.uniVerify.appSecretSet || uniVerify.appSecret.trim())) {
      throw new Error(`请填写 ${uniVerifyFields.value.secretLabel}`)
    }
  }
  if (section === 'mail') {
    if (mailFields.value.port) num(mail.port, 1, 65535, '端口')
    num(mail.codeLength, 4, 8, '验证码位数')
    num(mail.ttlMinutes, 1, 30, '有效期')
    num(mail.resendSeconds, 10, 600, '重发间隔')
    num(mail.timeoutSeconds, 3, 60, '请求超时')
    // 后端 configured 对 custom 只看 baseUrl + 发件邮箱，和 SMTP 的 host 互斥。
    if (mail.provider === 'custom' && !mail.baseUrl.trim()) throw new Error('请填写自建接口地址')
    if (!mail.from.trim() && !mail.username.trim()) throw new Error('请填写发件邮箱')
  }
}

const payloads = {
  ai: () => ({
    baseUrl: ai.baseUrl.trim(), model: ai.model.trim(), apiKey: ai.apiKey.trim(),
    timeoutMs: String(Number(ai.timeoutSeconds) * 1000), maxInputBytes: String(Number(ai.maxInputBytes)),
    enabled: ai.enabled ? '1' : '0', clearApiKey: clear.ai ? '1' : '0'
  }),
  sms: () => {
    // 只提交当前服务商真正使用的字段；后端保留未提交的专属字段。
    const fields = smsFields.value
    const body = {
      provider: sms.provider, baseUrl: sms.baseUrl.trim(),
      codeLength: sms.codeLength, ttlMs: String(Number(sms.ttlMinutes) * 60000),
      resendSeconds: sms.resendSeconds, timeoutMs: String(Number(sms.timeoutSeconds) * 1000),
      enabled: sms.enabled ? '1' : '0'
    }
    if (fields.appId) body.appId = sms.appId.trim()
    if (fields.appKey) body.appKey = sms.appKey.trim()
    if (fields.signName) body.signName = sms.signName.trim()
    if (fields.templateId) body.templateId = sms.templateId.trim()
    if (fields.templateParam) body.templateParam = sms.templateParam
    // 密钥输入框对所有通道都显示；留空表示沿用后端已存值，只有勾选「清除」才真正清空。
    if (sms.appSecret.trim()) body.appSecret = sms.appSecret.trim()
    if (clear.sms) body.clear_appSecret = '1'
    return body
  },
  uniVerify: () => {
    const fields = uniVerifyFields.value
    const body = {
      protocol: uniVerify.protocol, verifyUrl: uniVerify.verifyUrl.trim(),
      enabled: uniVerify.enabled ? '1' : '0'
    }
    if (fields.appId) body.appId = uniVerify.appId.trim()
    if (fields.appKey) body.appKey = uniVerify.appKey.trim()
    if (uniVerify.appSecret.trim()) body.appSecret = uniVerify.appSecret.trim()
    if (clear.uniVerify) body.clear_appSecret = '1'
    return body
  },
  campus: () => ({ baseUrl: campus.baseUrl.trim(), enabled: campus.enabled ? '1' : '0' }),
  push: () => ({
    appId: push.appId.trim(), appKey: push.appKey.trim(), masterSecret: push.masterSecret.trim(),
    enabled: push.enabled ? '1' : '0', clear_masterSecret: clear.push ? '1' : '0'
  }),
  // 邮件同样按发信方式裁剪：SMTP 的 host/port/账号/密码与自建接口的 baseUrl 互斥，
  // 两者混提会把另一侧的已存值覆盖成空。
  mail: () => {
    const fields = mailFields.value
    const body = {
      provider: mail.provider, from: mail.from.trim(), fromName: mail.fromName.trim(),
      codeLength: mail.codeLength, ttlMs: String(Number(mail.ttlMinutes) * 60000),
      resendSeconds: mail.resendSeconds, timeoutMs: String(Number(mail.timeoutSeconds) * 1000),
      enabled: mail.enabled ? '1' : '0'
    }
    if (fields.host) body.host = mail.host.trim()
    if (fields.port) body.port = mail.port
    if (fields.secure) body.secure = mail.secure ? '1' : '0'
    if (fields.username) body.username = mail.username.trim()
    if (fields.baseUrl) body.baseUrl = mail.baseUrl.trim()
    if (mail.password) body.password = mail.password
    if (clear.mail) body.clear_password = '1'
    return body
  }
}

const labels = { ai: 'AI 解析', sms: '短信', uniVerify: '本机号码登录', campus: '云枢校园', push: '消息推送', mail: '邮箱发信' }

async function save(section) {
  if (saving[section]) return
  error[section] = ''
  try {
    check(section)
    saving[section] = true
    await request('integrations', { section, ...payloads[section]() })
    ElMessage.success(`${labels[section]}配置已保存并生效`)
    clear[section] = false
    if (section === 'ai') ai.apiKey = ''
    if (section === 'sms') sms.appSecret = ''
    if (section === 'uniVerify') uniVerify.appSecret = ''
    if (section === 'push') push.masterSecret = ''
    if (section === 'mail') mail.password = ''
    await reload()
  } catch (e) { error[section] = e.message } finally { saving[section] = false }
}

async function testSms() {
  if (testing.sms) return
  error.sms = ''
  try {
    if (!/^1\d{10}$/.test(testPhone.value.trim())) throw new Error('请填写 11 位测试手机号')
    testing.sms = true
    await request('integrations/sms/test', { phone: testPhone.value.trim() })
    ElMessage.success('测试短信已发送，请查看手机')
  } catch (e) { error.sms = e.message } finally { testing.sms = false }
}

async function testMail() {
  if (testing.mail) return
  error.mail = ''
  try {
    if (!/.+@.+\..+/.test(testEmail.value.trim())) throw new Error('请填写测试收件邮箱')
    testing.mail = true
    await request('integrations/mail/test', { email: testEmail.value.trim() })
    ElMessage.success('测试邮件已发送，请查看收件箱')
  } catch (e) { error.mail = e.message } finally { testing.mail = false }
}
</script>
<style scoped>
.status-row { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; flex-wrap: wrap; }
.status-chip { padding: 3px 10px; border-radius: 999px; font-size: 13px; font-weight: 600; }
.status-chip.ok { background: rgba(64, 158, 255, .12); color: #409eff; }
.status-chip.off { background: rgba(144, 147, 153, .16); color: #909399; }
.status-hint { font-size: 13px; color: #909399; }
/* 两列自适应网格：窄屏自动回落单列，避免 el-row 在抽屉/窄容器里出现半列空白。
   行间距交给网格（0 20px）而不是让各格自己撑高——长 hint 的格子只影响本行。 */
.field-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0 20px; align-items: start; }
.field-grid > * { min-width: 0; }
/* auto-fit 会按宽度塞满列数，最后一格若独占一行仍只占 1 列宽；
   该格自带长提示时用整行，避免提示被挤在 260px 里逐行堆成高墙。 */
.field-grid > .wide { grid-column: 1 / -1; }
.clear-key { margin-top: 8px; }
.form-hint { margin: 6px 0 0; font-size: 12px; line-height: 1.6; color: #909399; }
/* Element Plus 的 .el-form-item__content 是 flex 容器，给输入框设 100% 后，
   复选框与说明会挤在同一行（「清除已保存的密钥 + 通道说明」并排）。两者都强制独占一行。 */
.clear-key, .form-hint { flex: 0 0 100%; }
.form-error { margin-bottom: 14px; }
.form-actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.test-input { width: 220px; }
.secure-check { margin-top: 6px; }
.usage-box { max-width: 920px; margin: 28px auto 0; padding-top: 18px; border-top: 1px solid rgba(128, 128, 128, .16); }
.usage-box h4 { margin: 0 0 8px; font-size: 14px; }
.usage-line { margin: 0 0 6px; font-size: 14px; }
.usage-line strong { font-variant-numeric: tabular-nums; }
.usage-note { margin: 0; font-size: 12px; color: #909399; }
</style>
