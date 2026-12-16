/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dashboard authentication is cookie-based. The server issues a Secure,
 * HttpOnly, SameSite session cookie after OAuth; never keep an owner secret
 * in browser storage or promote a caller with a bearer token.
 */
export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  return fetch(input, {
    ...init,
    headers,
    credentials: init.credentials ?? 'same-origin',
  });
}
