const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function uuid(value, name = 'id') {
  if (typeof value !== 'string' || !UUID.test(value.trim())) {
    const error = new Error(`${name}: требуется полный UUID в формате 8-4-4-4-12`);
    error.status = 400;
    error.code = 'VALIDATION_ERROR';
    throw error;
  }
  return value.trim().toLowerCase();
}
