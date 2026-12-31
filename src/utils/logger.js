import fs from 'node:fs';
import path from 'node:path';

/**
 * Masks sensitive credentials/tokens before persisting any log line to disk.
 */
export function redactSecrets(input = '') {
  let out = String(input ?? '');
  if (!out) return '';
  // JSON-style key/value fields
  out = out.replace(
    /("(?:bangumiToken|dandanplayAppSecret|apiToken|x-animer-token|authorization)"\s*:\s*")([^"]*)(")/gi,
    '$1[REDACTED]$3'
  );
  // Header or key=value pairs
  out = out.replace(
    /\b(X-Animer-Token|bangumiToken|dandanplayAppSecret)\s*[:=]\s*([^\s,;'"&}]+)/gi,
    '$1=[REDACTED]'
  );
  // Authorization Bearer tokens
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  // Query parameter ?token=<hex>
  out = out.replace(/([?&]token=)([a-zA-Z0-9._-]{8,})/gi, '$1[REDACTED]');
  return out;
}

export function createLogger({
  dataDir = '',
  maxBytes = 2 * 1024 * 1024,
  maxFiles = 2,
  echoConsole = false,
} = {}) {
  const safeMaxBytes = Math.max(256, Number(maxBytes) || 2 * 1024 * 1024);
  const safeMaxFiles = Math.max(1, Math.min(10, Number(maxFiles) || 2));
  const logDir = dataDir ? path.join(dataDir, 'logs') : '';
  const logPath = logDir ? path.join(logDir, 'animer.log') : '';

  let currentSize = 0;
  let dirReady = false;

  if (logPath && fs.existsSync(logPath)) {
    try {
      currentSize = fs.statSync(logPath).size || 0;
      dirReady = true;
    } catch {
      currentSize = 0;
    }
  }

  function ensureDir() {
    if (!logDir || dirReady) return Boolean(logDir);
    try {
      fs.mkdirSync(logDir, { recursive: true });
      dirReady = true;
      return true;
    } catch {
      return false;
    }
  }

  function rotateIfNeeded(incomingBytes) {
    if (!logPath || currentSize + incomingBytes <= safeMaxBytes) return;
    try {
      // Remove oldest archive beyond maxFiles
      const oldest = `${logPath}.${safeMaxFiles}`;
      if (fs.existsSync(oldest)) {
        fs.unlinkSync(oldest);
      }
      for (let i = safeMaxFiles - 1; i >= 1; i--) {
        const src = `${logPath}.${i}`;
        const dst = `${logPath}.${i + 1}`;
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      }
      if (fs.existsSync(logPath)) {
        fs.renameSync(logPath, `${logPath}.1`);
      }
      currentSize = 0;
    } catch {
      // Never crash the server if log rotation fails
    }
  }

  function formatMeta(meta) {
    if (meta === null || meta === undefined) return '';
    if (meta instanceof Error) {
      return ` ${meta.message}`;
    }
    if (typeof meta === 'string') {
      return meta ? ` ${meta}` : '';
    }
    try {
      return ` ${JSON.stringify(meta)}`;
    } catch {
      return '';
    }
  }

  function write(level, scope, message, meta = null) {
    const ts = new Date().toISOString();
    const raw = `[${ts}] [${String(level || 'INFO').toUpperCase()}] [${scope || 'app'}] ${String(message || '')}${formatMeta(meta)}`;
    const safeLine = `${redactSecrets(raw).replace(/\r?\n/g, ' ')}\n`;

    if (echoConsole) {
      if (level === 'ERROR') console.error(safeLine.trimEnd());
      else console.log(safeLine.trimEnd());
    }

    if (!logPath || !ensureDir()) return;
    try {
      const byteLen = Buffer.byteLength(safeLine, 'utf8');
      rotateIfNeeded(byteLen);
      fs.appendFileSync(logPath, safeLine, 'utf8');
      currentSize += byteLen;
    } catch {
      // Ignore disk write errors to keep server resilient
    }
  }

  function readTail(maxLines = 200, maxBytesToRead = 64 * 1024) {
    const clampedLines = Math.max(1, Math.min(1000, Number(maxLines) || 200));
    if (!logPath || !fs.existsSync(logPath)) {
      return { logPath, logDir, fileSize: 0, lines: [] };
    }
    try {
      const stat = fs.statSync(logPath);
      const fileSize = stat.size || 0;
      if (fileSize === 0) {
        return { logPath, logDir, fileSize: 0, lines: [] };
      }
      const readLen = Math.min(fileSize, Math.max(1024, Number(maxBytesToRead) || 64 * 1024));
      const startOffset = Math.max(0, fileSize - readLen);
      const buf = Buffer.alloc(readLen);
      const fd = fs.openSync(logPath, 'r');
      try {
        fs.readSync(fd, buf, 0, readLen, startOffset);
      } finally {
        fs.closeSync(fd);
      }
      let text = buf.toString('utf8');
      // If we started mid-line, drop the partial leading fragment
      if (startOffset > 0) {
        const firstNl = text.indexOf('\n');
        if (firstNl >= 0) text = text.slice(firstNl + 1);
      }
      const allLines = text.split(/\r?\n/).filter(Boolean);
      const lines = allLines.slice(-clampedLines);
      return { logPath, logDir, fileSize, lines };
    } catch {
      return { logPath, logDir, fileSize: 0, lines: [] };
    }
  }

  function clearLogs() {
    if (!logPath) return;
    try {
      if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
      for (let i = 1; i <= safeMaxFiles + 1; i++) {
        const rotated = `${logPath}.${i}`;
        if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
      }
      currentSize = 0;
    } catch {
      // ignore cleanup errors
    }
  }

  return {
    logDir,
    logPath,
    info: (scope, msg, meta = null) => write('INFO', scope, msg, meta),
    warn: (scope, msg, meta = null) => write('WARN', scope, msg, meta),
    error: (scope, msg, meta = null) => write('ERROR', scope, msg, meta),
    readTail,
    clearLogs,
  };
}
