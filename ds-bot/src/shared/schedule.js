// DSH uses the same source for edits and deliveries. Only an edit has this
// header on its own first line. A reminder can quote it inside JSON.
export function isScheduleChange(message) {
  if (message?.source?.kind !== 'schedule') return false
  const { content } = message
  const text = Array.isArray(content)
    ? content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
    : String(content ?? '')
  return /^\[SCHEDULE CHANGE\](?:\r?\n|$)/.test(text.trimStart())
}
