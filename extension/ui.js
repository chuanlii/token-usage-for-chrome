const COMMON_ERRORS = {
  offline: '网络请求失败。检查连接后刷新。',
  timeout: '查询超时，请稍后刷新。',
  busy: '服务暂时限制查询频率，请稍后刷新。',
  unavailable: '用量服务暂不可用，请稍后刷新或查看官方页面。',
  redirect: '服务器要求跳转，请打开官方页面确认登录或网络状态。',
  'non-json': '服务器返回了网页或其他非 JSON 内容，请打开官方页面检查。',
  format: '用量数据格式有变化，请查看官方页面。',
  permission: '网站访问权限已关闭，请到设置重新授权。',
  'no-usage': '当前账号没有返回可展示的 Codex 额度窗口。请查看官方用量页。',
};

const SOURCE_ERRORS = {
  codex: {
    login: '请在此 Chrome 配置中登录 ChatGPT 后刷新。',
    auth: 'ChatGPT 会话无法读取 Codex 用量。请重新登录后重试，或查看官方用量页。',
    denied: '网页会话未获准读取 Codex 用量。请查看官方用量页。',
  },
  go: {
    auth: 'OpenCode API Key 无效或已撤销。请在设置中更换。',
    subscription: '此密钥未获得 OpenCode Go 订阅访问权限。请核对控制台。',
  },
};

const STAGES = {
  'chatgpt-session': '读取 ChatGPT 登录会话',
  'codex-usage': '查询 Codex 用量',
  'codex-banked-resets': '查询手动重置额度',
  'go-usage': '查询 OpenCode Go 用量',
};

export function errorMessage(id, error, diagnostic) {
  const message = SOURCE_ERRORS[id][error] ?? COMMON_ERRORS[error] ?? COMMON_ERRORS.unavailable;
  const stage = STAGES[diagnostic?.stage];
  if (!stage) return message;

  const details = [];
  if (diagnostic.phase === 'body') details.push('读取响应内容');
  if (diagnostic.phase === 'data') details.push('检查接口数据');
  if (Number.isInteger(diagnostic.status)) details.push(`HTTP ${diagnostic.status}`);
  if (diagnostic.attempts > 1) details.push(`尝试 ${diagnostic.attempts} 次`);
  const suffix = details.length ? `（${details.join(' · ')}）` : '';
  return `${stage}失败${suffix}。${message}`;
}

export async function request(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (result?.view) return result.view;
  throw new Error(result?.error ?? 'internal');
}
