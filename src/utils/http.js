export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function send(res, data, status = 200) {
  return res.status(status).json({ data });
}

export function validate(schema, payload) {
  const parsed = schema.safeParse(payload);
  if (parsed.success) return parsed.data;
  throw new HttpError(422, 'VALIDATION_FAILED', 'Check the highlighted fields.', parsed.error.issues.map(issue => ({
    field: issue.path.join('.'),
    message: issue.message,
  })));
}
