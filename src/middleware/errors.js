import { HttpError } from '../utils/http.js';

export function errorHandler(logger) {
  return (error, req, res, next) => {
    if (res.headersSent) return next(error);
    let safe = error;
    if (error.type === 'entity.parse.failed') safe = new HttpError(400, 'BAD_JSON', 'Invalid JSON body.');
    if (error.type === 'entity.too.large') safe = new HttpError(413, 'BODY_TOO_LARGE', 'The request body is too large.');
    if (!(safe instanceof HttpError)) {
      logger.error('Request failed', { requestId: req.id, name: error.name, code: typeof error.code === 'number' ? error.code : undefined });
      safe = new HttpError(500, 'INTERNAL_ERROR', 'Something went wrong. Try again.');
    }
    return res.status(safe.status).json({
      error: { code: safe.code, message: safe.message, details: safe.details, requestId: req.id },
    });
  };
}
