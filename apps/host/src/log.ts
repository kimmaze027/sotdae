// Plain timestamped logging to stderr. Never pass keys, tokens, pairing URIs,
// terminal input, or terminal output to it.
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export function consoleLogger(stream: NodeJS.WritableStream = process.stderr): Logger {
  const write = (level: string, message: string) => stream.write(`${new Date().toISOString()} ${level} ${message}\n`);
  return {
    info: (message) => write('info ', message),
    warn: (message) => write('warn ', message),
    error: (message) => write('error', message),
  };
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
