// Plain Enter on an empty composer while the Bot works submits nothing in the
// shell. DS Bot reads it as "steer my queued messages into the running turn" —
// the queue dock's steer button for every queued row at once (#839).

// The composer can steer: idle draft, no text, no attachments, and at least one
// queued message of the user's own. Team deliveries and replies also sit in the
// queue and stay there.
export const steerable = input => input !== undefined
  && input.phase === 'plain'
  && input.draft.trim() === ''
  && input.attachmentIds.length === 0
  && input.queue.some(message => message.source?.kind === 'user')

export const enterSteers = (event, input) => event.key === 'Enter'
  && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
  && !event.getModifierState?.('AltGraph')
  && !event.isComposing && event.keyCode !== 229 && !event.repeat
  && steerable(input)

// Steers the user's queued messages in FIFO order, like the queue dock's steer
// button per row. Never include late arrivals. Losing a race for one row
// must not leave unrelated later rows behind.
export const steerQueued = async (session) => {
  try {
    const inbox = session.projections.faceOf('inbox')
    const rows = () => (inbox.getSnapshot()?.['next-turn'] ?? []).filter(row => row.source?.kind === 'user')
    const selected = rows().map(row => row.id)
    for (const [index, id] of selected.entries()) {
      if (index && !rows().some(row => row.id === id)) continue
      const result = await session.updateQueue(id, { kind: 'steer' })
      if (result.ok || result.error?.code === 'session/queue-item-not-found') continue
      if (result.error?.code !== 'session/steer-unavailable') return 'failed'
      const left = new Set(selected.slice(index))
      const remaining = rows().filter(row => left.has(row.id)).length
      return remaining ? { remaining } : 'done'
    }
    return 'done'
  } catch {
    return 'failed'
  }
}
