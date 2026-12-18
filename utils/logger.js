const pino = require('pino');

const isDev = process.env.NODE_ENV !== 'production';

const logger = pino({
    level: process.env.LOG_LEVEL || (isDev ? 'debug' : 'info'),
    ...(isDev && {
        transport: {
            target: 'pino-pretty',
            options: {
                // Цвет — только при интерактивном терминале; под supervise-daemon
                // stdout уходит в syslog, ANSI-коды там только замусоривают файл.
                colorize: !!process.stdout.isTTY,
                translateTime: 'HH:MM:ss',
                ignore: 'pid,hostname',
                messageFormat: '{msg}'
            }
        }
    }),
    serializers: {
        err: pino.stdSerializers.err,
        req: pino.stdSerializers.req,
        res: pino.stdSerializers.res
    }
});

module.exports = logger;
