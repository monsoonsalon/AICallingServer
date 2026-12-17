import { createLogger, format, transports } from 'winston';

export function makeLogger(env) {
  return createLogger({
    silent: env.NODE_ENV === 'test',
    level: 'info',
    format: format.combine(format.timestamp(), format.json()),
    transports: [new transports.Console()],
  });
}
