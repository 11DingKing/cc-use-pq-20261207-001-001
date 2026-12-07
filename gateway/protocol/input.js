export class Fault extends Error {
  constructor(status, code, data = {}) {
    super(code);
    this.status = status;
    this.data = data;
  }
}

export function requireWhen(ok, status, code, data) {
  if (!ok) throw new Fault(status, code, data);
}

export function record(value, required, optional = []) {
  requireWhen(value && typeof value === 'object' && !Array.isArray(value), 422, 'OBJECT_EXPECTED');
  const fields = new Set([...required, ...optional]);
  for (const field of Object.keys(value)) {
    requireWhen(fields.has(field), 422, 'UNEXPECTED_FIELD', { field });
  }
  for (const field of required) {
    requireWhen(Object.hasOwn(value, field), 422, 'MISSING_FIELD', { field });
  }
  return value;
}

export function key(value, field) {
  requireWhen(typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value),
    422, 'BAD_IDENTIFIER', { field });
  return value;
}

export function serial(value, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
  requireWhen(Number.isSafeInteger(value) && value >= min && value <= max,
    422, 'BAD_INTEGER', { field, min, max });
  return value;
}

export function label(value, field, max = 120) {
  requireWhen(typeof value === 'string' && value.length > 0 && value.length <= max &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value), 422, 'BAD_TEXT', { field });
  return value;
}

export function choice(value, choices, field) {
  requireWhen(choices.includes(value), 422, 'BAD_CHOICE', { field });
  return value;
}

export function hex(value, field) {
  requireWhen(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value),
    422, 'BAD_HEX_DIGEST', { field });
  return value;
}

export function queryValue(url, field, fallback, maximum) {
  const values = url.searchParams.getAll(field);
  if (!values.length) return fallback;
  requireWhen(values.length === 1 && /^(0|[1-9][0-9]*)$/.test(values[0]), 400, 'BAD_QUERY');
  return serial(Number(values[0]), field, 0, maximum);
}

export function present(row, code) {
  requireWhen(row, 404, code);
  return row;
}
