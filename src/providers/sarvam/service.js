const origin = 'https://apps.sarvam.ai';
const escaped = value => encodeURIComponent(value);

const validationFields = [
  ['app_config.app_id', 'Sarvam app ID'],
  ['app_config.app_version', 'committed agent version'],
  ['app_config.connection_config.connection_id', 'telephony connection ID'],
  ['app_config.connection_config.agent_phone_number', 'Sarvam caller number'],
  ['app_config.connection_config', 'managed telephony connection'],
  ['app_config.agent_variables', 'agent input variables'],
  ['user_config.user_phone_number', 'recipient phone number'],
  ['webhook_config.url', 'public HTTPS webhook URL'],
  ['webhook_config', 'webhook configuration'],
  ['org_id', 'Sarvam organisation ID'],
  ['workspace_id', 'Sarvam workspace ID'],
];

function validationHint(detail) {
  if (!Array.isArray(detail)) return undefined;
  const fields = new Set();
  for (const issue of detail) {
    if (!Array.isArray(issue?.loc) || issue.loc.some(part => typeof part !== 'string' && typeof part !== 'number')) continue;
    const path = issue.loc.filter((part, index) => index !== 0 || !['body', 'path'].includes(part)).join('.');
    const field = validationFields.find(([key]) => path === key || path.startsWith(`${key}.`));
    if (field) fields.add(field[1]);
  }
  return fields.size ? `Sarvam flagged these fields. Check ${[...fields].join(', ')}.` : undefined;
}

function validationMessage(response, payload, apiKey) {
  const detail = response?.detail;
  const message = [
    detail, detail?.message, detail?.msg, response?.message, response?.error?.message, response?.error,
    ...(Array.isArray(detail) ? detail.slice(0, 4).map(issue => issue?.msg) : []),
  ].find(value => typeof value === 'string' && value.trim());
  if (!message || message.trimStart().startsWith('<')) return undefined;

  const callbackUrl = URL.parse(payload?.webhook_config?.url ?? '');
  const values = [
    apiKey, payload?.user_config?.user_phone_number,
    payload?.app_config?.connection_config?.agent_phone_number,
    callbackUrl?.searchParams.get('key'),
    ...Object.values(payload?.app_config?.agent_variables ?? {}),
  ].filter(value => typeof value === 'string' && value.length >= 2).sort((a, b) => b.length - a.length);
  let safe = message;
  for (const value of values) safe = safe.replace(new RegExp(RegExp.escape(value), 'gi'), '[redacted]');
  safe = safe.replace(/https?:\/\/[^\s<>"']+/gi, '[URL]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[email]')
    .replace(/\+?\b\d(?:[\s().-]*\d){9,14}\b/g, '[phone]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 280);
  return safe ? `Sarvam detail: ${safe}` : undefined;
}

export class SarvamError extends Error {
  constructor(kind, status, retryMs, hint) {
    super(`Sarvam request ${kind}`);
    this.kind = kind;
    this.status = status;
    this.retryMs = retryMs;
    this.hint = hint;
  }
}

export function outboundPayload(call, { webhookUrl, toolToken, storeName, sendLeadVariables }) {
  const variables = {};
  if (sendLeadVariables) {
    Object.assign(variables, { customer_name: call.customerName, call_purpose: call.purpose });
    if (storeName) variables.store_name = storeName;
  }
  if (call.transferMode === 'dynamic') {
    Object.assign(variables, { desk_call_id: String(call._id), desk_route_token: toolToken, transfer_phone: '' });
  }
  return {
    app_config: {
      app_id: call.appId,
      app_version: call.appVersion,
      connection_config: { connection_id: call.connectionId, agent_phone_number: call.callerPhone },
      ...(Object.keys(variables).length > 0 && { agent_variables: variables }),
    },
    user_config: { user_phone_number: call.phone },
    webhook_config: { url: webhookUrl, metadata: { call_id: String(call._id) } },
  };
}

function retryAfter(value) {
  if (!value) return undefined;
  const delay = Number.isFinite(Number(value)) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : undefined;
}

function filters(conditions) {
  return JSON.stringify(Object.entries(conditions).map(([field, value]) => ({ field, value, operator: 'equals' })));
}

export function makeSarvam(env, http) {
  const org = escaped(env.SARVAM_ORG_ID);
  const workspace = escaped(env.SARVAM_WORKSPACE_ID);
  const deployments = `/api/app-authoring/v1/orgs/${org}/workspaces/${workspace}/deployments`;
  const analytics = appId => `/api/analytics/v1/${org}/${workspace}/${escaped(appId)}`;

  async function request(method, path, options = {}) {
    try {
      return await http.request({
        method, url: origin + path, timeout: options.responseType === 'stream' ? 20_000 : 10_000,
        headers: { 'X-API-Key': env.SARVAM_API_KEY }, maxRedirects: 0,
        maxContentLength: 6 * 1024 * 1024, ...options,
      });
    } catch (error) {
      const status = error.response?.status;
      // Only a definite rejection releases an outbound reservation. No outbound POST is replayed.
      const rejected = [400, 401, 403, 404, 405, 422, 429].includes(status);
      const data = error.response?.data;
      if (options.responseType === 'stream') data?.destroy?.();
      const hint = status === 422 && method === 'POST'
        ? validationHint(data?.detail) ?? validationMessage(data, options.data, env.SARVAM_API_KEY)
        : undefined;
      throw new SarvamError(rejected ? 'rejected' : 'unresolved', status, retryAfter(error.response?.headers?.['retry-after']), hint);
    }
  }

  function params(call, conditions) {
    return {
      start_datetime: new Date(new Date(call.createdAt).getTime() - 60_000).toISOString(),
      end_datetime: new Date().toISOString(),
      filter_conditions: filters(conditions),
      limit: 10,
    };
  }

  return {
    async listDeployments() {
      const items = [];
      while (true) {
        const { data } = await request('GET', deployments, { params: { offset: items.length, limit: 100 } });
        if (!Array.isArray(data?.items) || !Number.isInteger(data.total)) throw new SarvamError('unresolved');
        items.push(...data.items);
        if (items.length >= data.total || !data.items.length) return items;
      }
    },
    async deployment(id) {
      return (await request('GET', `${deployments}/${escaped(id)}`)).data;
    },
    async changeDeploymentStatus(id, action) {
      return (await request('PUT', `${deployments}/${escaped(id)}/status`, { data: { action } })).data;
    },
    async outbound(call, config) {
      const url = `/api/outbounds/v1/orgs/${org}/workspaces/${workspace}/outbounds`;
      const { data } = await request('POST', url, { data: outboundPayload(call, config) });
      if (typeof data?.attempt_id !== 'string' || !data.attempt_id || data.attempt_id.length > 200) {
        throw new SarvamError('unresolved');
      }
      return data.attempt_id;
    },
    async attempt(call, attemptId) {
      const { data } = await request('GET', `${analytics(call.appId)}/attempts`, {
        params: params(call, { attempt_id: attemptId }),
      });
      return data?.items?.find(item => item.attempt_id === attemptId);
    },
    async interaction(call, interactionId, attemptId = call.attemptId) {
      const field = interactionId ? 'interaction_id' : 'job_id';
      const expected = interactionId || attemptId;
      if (!expected) return undefined;
      const { data } = await request('GET', `${analytics(call.appId)}/interactions`, {
        params: { ...params(call, { [field]: expected }), include_forwarded_calls: true },
      });
      return data?.items?.find(item => item[field] === expected && (!attemptId || !item.job_id || item.job_id === attemptId));
    },
    async recording(call, type, range) {
      const suffix = type === 'human' ? '/forwarded' : '';
      return request('GET', `${analytics(call.appId)}/recordings/${escaped(call.interactionId)}${suffix}`, {
        responseType: 'stream', ...(range && { headers: { 'X-API-Key': env.SARVAM_API_KEY, Range: range } }),
      });
    },
  };
}
