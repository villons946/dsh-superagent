/**
 * 插件自身的诊断日志：输出前统一过 `scrub`，避免我们的日志成为密钥泄漏口。
 */
import { scrub } from './redaction/redact.js'

export function log(line: string): void {
  console.log(scrub(line))
}
