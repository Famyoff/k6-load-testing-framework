export function isValidToken(token) {
  return typeof token === 'string' && /^[\x21-\x7e]+$/.test(token);
}

/**
 * Возвращает объект с базовыми заголовками.
 *
 * @param {string} [token] - Bearer-токен авторизации (опционально)
 * @param {object} [opts] - Опции
 * @param {boolean} [opts.withContentType=true] - Добавлять Content-Type: application/json (false для GET-запросов)
 * @returns {object} Заголовки для передачи в k6 http.get/post params
 */
export function getBaseHeaders(token, opts) {
  if (token !== undefined && !isValidToken(token)) {
    throw new Error('getBaseHeaders: invalid token');
  }

  const withContentType = !(opts && opts.withContentType === false);
  const headers = {
    Accept: 'application/json',
  };

  if (withContentType) {
    headers['Content-Type'] = 'application/json';
  }

  if (token !== undefined) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  return headers;
}
