import { HttpError } from '../../utils/http.js';

const version = '2026-10';
const checkoutFields = `
  id name createdAt updatedAt completedAt
  customer { firstName lastName defaultPhoneNumber { phoneNumber } }
  billingAddress { phone }
  shippingAddress { phone }
  lineItems(first: 5) { nodes { title } }
`;
const abandonedQuery = `query CheckoutRecoveryLeads($cursor: String, $filter: String!) {
  abandonedCheckouts(first: 40, after: $cursor, query: $filter, sortKey: CREATED_AT, reverse: true) {
    nodes { ${checkoutFields} }
    pageInfo { hasNextPage endCursor }
  }
}`;
const eligibilityQuery = `query CheckoutRecoveryEligibility($id: ID!, $filter: String!) {
  abandonedCheckouts(first: 2, query: $filter) { nodes { ${checkoutFields} } }
  abandonmentByAbandonedCheckoutId(abandonedCheckoutId: $id) { customerHasNoOrderSinceAbandonment }
}`;

export const shopifyCheckoutId = /^gid:\/\/shopify\/AbandonedCheckout\/(\d+)$/;
const throttled = () => new HttpError(503, 'SHOPIFY_THROTTLED', 'Shopify is rate limiting requests. Wait and try again.');
const badResponse = () => new HttpError(502, 'SHOPIFY_BAD_RESPONSE', 'Shopify returned an unexpected checkout response.');
const missingScopes = () => new HttpError(422, 'SHOPIFY_PERMISSIONS', 'Confirm the installed Shopify app has read_orders and read_customers and its store administrator can manage abandoned checkouts.');
const protectedData = () => new HttpError(422, 'SHOPIFY_PROTECTED_DATA', 'Shopify denied customer data access. In the Dev Dashboard, open the installed app’s Settings → Access requests and check access to customer Name and Phone.');

function requestError(stage, error) {
  const status = error.response?.status;
  if (status === 429) return throttled();
  if (!status) {
    if (['ENOTFOUND', 'EAI_AGAIN'].includes(error.code)) {
      return new HttpError(502, 'SHOPIFY_DNS', 'The server could not resolve the Shopify host. Check the exact myshopify.com domain in SHOPIFY_SHOP and your DNS connection.');
    }
    if (['ETIMEDOUT', 'ECONNABORTED'].includes(error.code)) {
      return new HttpError(504, 'SHOPIFY_TIMEOUT', `Shopify timed out during ${stage}. Try syncing again.`);
    }
    return new HttpError(502, 'SHOPIFY_NETWORK', `The server could not reach Shopify during ${stage}. Check the server’s internet connection.`);
  }

  if (stage === 'app authentication') {
    const payload = error.response.data;
    const description = [payload, payload?.error, payload?.error_description, payload?.errors]
      .filter(value => typeof value === 'string').join(' ').toLowerCase();
    if (description.includes('shop_not_permitted')) {
      return new HttpError(422, 'SHOPIFY_WRONG_ORGANIZATION', 'Shopify requires this app and store to belong to the same organisation. Check the organisation in the Dev Dashboard and the store in SHOPIFY_SHOP.');
    }
    if (description.includes('app_not_installed')) {
      return new HttpError(422, 'SHOPIFY_APP_NOT_INSTALLED', 'Install the Shopify app on the exact store named in SHOPIFY_SHOP. In the Dev Dashboard, open the app and check its Installs card.');
    }
    if ([400, 401, 403].includes(status)) {
      return new HttpError(422, 'SHOPIFY_APP_AUTH', 'Shopify rejected app authentication. Copy the Client ID and Client secret from Settings for the app installed on this store.');
    }
  } else if (status === 401) {
    return new HttpError(422, 'SHOPIFY_TOKEN_REJECTED', 'Shopify rejected the Admin API token. Check that the app or token belongs to the store in SHOPIFY_SHOP.');
  } else if (status === 403) {
    return missingScopes();
  }
  if ([301, 302, 303, 307, 308, 404].includes(status)) {
    return new HttpError(422, 'SHOPIFY_STORE_HOST', 'Shopify redirected the request or could not find the endpoint. Use the store’s original myshopify.com domain in SHOPIFY_SHOP.');
  }
  return new HttpError(502, 'SHOPIFY_HTTP_ERROR', `Shopify returned HTTP ${status} during ${stage}.`);
}

export function makeShopify(env, http, now = () => Date.now()) {
  const configured = Boolean(env.shopifyDomain && (env.SHOPIFY_ADMIN_ACCESS_TOKEN
    || (env.SHOPIFY_CLIENT_ID && env.SHOPIFY_CLIENT_SECRET)));
  const origin = configured ? `https://${env.shopifyDomain}` : null;
  let token;
  let pending;

  async function request(stage, options) {
    try {
      return await http.request({
        ...options,
        timeout: 7000,
        maxRedirects: 0,
        maxContentLength: 2 * 1024 * 1024,
      });
    } catch (error) {
      throw requestError(stage, error);
    }
  }

  function accessToken() {
    if (env.SHOPIFY_ADMIN_ACCESS_TOKEN) return env.SHOPIFY_ADMIN_ACCESS_TOKEN;
    if (token?.expiresAt > now()) return token.value;
    pending ||= (async () => {
      const { data } = await request('app authentication', {
        method: 'POST', url: `${origin}/admin/oauth/access_token`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: new URLSearchParams({
          grant_type: 'client_credentials', client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET,
        }).toString(),
      });
      if (typeof data?.access_token !== 'string' || !data.access_token || !Number.isFinite(data.expires_in) || data.expires_in < 120) {
        throw new HttpError(502, 'SHOPIFY_AUTH_RESPONSE', 'Shopify returned an unexpected token response. Check the app installation and SHOPIFY_SHOP.');
      }
      const scopes = new Set(String(data.scope ?? '').split(',').map(scope => scope.trim()));
      if (!['read_orders', 'read_customers'].every(scope => scopes.has(scope))) throw missingScopes();
      token = { value: data.access_token, expiresAt: now() + (data.expires_in - 60) * 1000 };
      return token.value;
    })().finally(() => { pending = undefined; });
    return pending;
  }

  async function graphql(query, variables) {
    if (!configured) throw new HttpError(409, 'SHOPIFY_NOT_CONFIGURED', 'Configure Shopify credentials on the server before syncing checkouts.');
    const { data } = await request('checkout read', {
      method: 'POST', url: `${origin}/admin/api/${version}/graphql.json`,
      headers: { 'X-Shopify-Access-Token': await accessToken() },
      data: { query, variables },
    });
    const errors = Array.isArray(data?.errors) ? data.errors : [];
    if (errors.some(error => error?.extensions?.code === 'THROTTLED')) throw throttled();
    if (errors.some(error => /protected customer|not approved to access.*\b(?:Customer|MailingAddress)\b/i.test(error?.message ?? '')
      || (error?.extensions?.code === 'ACCESS_DENIED' && Array.isArray(error.path)
        && error.path.some(part => ['customer', 'defaultPhoneNumber', 'billingAddress', 'shippingAddress', 'phone', 'phoneNumber'].includes(part))))) throw protectedData();
    if (errors.some(error => error?.extensions?.code === 'ACCESS_DENIED')) throw missingScopes();
    if (errors.length) throw new HttpError(502, 'SHOPIFY_CHECKOUT_QUERY', 'Shopify rejected the abandoned-checkout query. Verify the app can manage abandoned checkouts and read customer data.');
    if (!data?.data) throw badResponse();
    return data.data;
  }

  return {
    configured,
    async abandoned({ cursor, days = 7, until = new Date(now()).toISOString() } = {}) {
      const since = new Date(Date.parse(until) - days * 86_400_000).toISOString();
      const data = await graphql(abandonedQuery, {
        cursor, filter: `status:open recovery_state:not_recovered created_at:>='${since}' created_at:<='${until}'`,
      });
      if (!Array.isArray(data.abandonedCheckouts?.nodes) || typeof data.abandonedCheckouts?.pageInfo?.hasNextPage !== 'boolean') {
        throw badResponse();
      }
      return data.abandonedCheckouts;
    },
    async recheck(id) {
      const match = shopifyCheckoutId.exec(id);
      if (!match) throw new HttpError(422, 'BAD_CHECKOUT_ID', 'This lead has an invalid Shopify checkout ID.');
      const data = await graphql(eligibilityQuery, { id, filter: `id:${match[1]}` });
      if (!Array.isArray(data.abandonedCheckouts?.nodes)) throw badResponse();
      return {
        checkout: data.abandonedCheckouts.nodes.find(row => row.id === id),
        noOrder: data.abandonmentByAbandonedCheckoutId?.customerHasNoOrderSinceAbandonment,
      };
    },
  };
}
