'use strict';

const TRANSIENT_PATTERN = /\b(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|429|Too Many Requests|502|Bad Gateway|503|Service Unavailable|504|Gateway Timeout)\b/i;
const HARNESS_PATH_PATTERN = /(tools[\\/]sdlc-runner[\\/]|skills[\\/]sdlc-[^\\/]+[\\/])/i;
const APP_PATH_PATTERN = /(dental-crm-backend|dental-crm-ui|gradlew|junit|vitest|quasar|vite|playwright)/i;

/**
 * Classify a failure signal into `'transient'`, `'harness'`, or `'app'`.
 * Transient upstream/network errors take precedence even when thrown from `tools/sdlc-runner/`.
 */
function classifyFailure({ error = '', stack = '', failingFile = '', targetRepo = '', operateFlag = null, failureClass = null } = {}) {
  const combined = `${error}\n${stack}\n${failingFile}`;
  if (TRANSIENT_PATTERN.test(combined)) return 'transient';
  if (failureClass === 'harness' || operateFlag === 'harness') return 'harness';
  if (operateFlag === 'app') return 'app';
  if (HARNESS_PATH_PATTERN.test(combined)) return 'harness';
  if (targetRepo || APP_PATH_PATTERN.test(combined)) return 'app';
  return 'app';
}

module.exports = { classifyFailure };
