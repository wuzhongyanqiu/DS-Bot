// An owner can seat the two existing identities in a closed editorial room.
// Its input is drawn from the room log and the public issue export. Neither
// identity takes its direct conversation, tools, memory or folder into the room.
import { SOURCE_KIND } from '../constants.js'
import { editionAudience, editionQuestion, readEditions } from './edition-context.js'

export function editionRooms(rt, forBot, ready) {
  function pair(editor, reader) {
    const publisher = rt.botOf(editor)
    const assistant = rt.botOf(reader)
    const conn = forBot(reader)
    if (!publisher || !assistant || editor === reader || publisher.private || publisher.isolation || assistant.isolation
      || rt.engineOfBot(publisher) !== 'local-codex-cli' || !ready(conn)) return
    return { editor, reader, audience: editionAudience(conn.id, conn.groupQuery.chatKey) }
  }

  function check(desk, members) {
    const { editor, reader, audience } = desk
    if (!audience || members.length !== 2 || !members.includes(editor) || !members.includes(reader)
      || pair(editor, reader)?.audience !== audience
      || Object.values(rt.state.rooms).some(room => room.editionDesk?.reader === reader)) {
      throw new Error('Choose one local Codex editor and one bound private WeCom assistant without an existing editorial room.')
    }
  }

  const ownerOf = sessionId => {
    const owner = rt.groupOwners?.get(sessionId)
    const room = owner && rt.roomOf(owner.roomId)
    if (room?.editionDesk) return { room, botId: owner.botId }
  }

  // A real group round, verified against the host's pending delivery, is the
  // only entrance. Ignore lookalike messages and never fall through to the
  // general CLI adapter for either of these room Sessions.
  const pending = new Map()
  function event(sessionId, source) {
    const owner = ownerOf(sessionId)
    if (!owner) return false
    const { room, botId } = owner
    const waiter = rt.roomWaiters?.get(source?.exchangeId)
    if (source?.kind === SOURCE_KIND && source.form === 'relay' && source.role === 'room' && source.roomId === room.id
      && waiter?.sessionId === sessionId && waiter.roomId === room.id && waiter.botId === botId) {
      pending.set(sessionId, source.exchangeId)
    }
    return true
  }

  function take(sessionId) {
    const ticket = pending.get(sessionId)
    pending.delete(sessionId)
    const owner = ownerOf(sessionId)
    if (!owner) return ticket ? [] : undefined
    if (!ticket || rt.roomWaiters?.get(ticket)?.sessionId !== sessionId) return []
    const { botId, room } = owner
    const { editor, reader, audience } = room.editionDesk
    const active = () => !!audience && ownerOf(sessionId)?.room === room && room.sessions?.[botId] === sessionId
      && room.members.length === 2 && room.members.includes(reader) && room.members.includes(editor)
      && (botId === editor || botId === reader) && room.admin === editor && room.workDir
      && room.permission === 'read-only' && pair(editor, reader)?.audience === audience
    if (!active()) return []
    const conn = forBot(reader)
    const lines = (room.log ?? []).filter(line => !line.kind && !line.via && typeof line.text === 'string'
      && (line.botId === undefined || room.members.includes(line.botId))).slice(-12)
    const question = lines.findLast(line => line.botId === undefined)?.text
    if (!question) return []
    const discussion = lines.map(line => ({
      speaker: line.botId === undefined ? 'user' : rt.botOf(line.botId).name, text: line.text.slice(0, 1600),
    }))
    return [{
      active, name: rt.botOf(botId).name, cwd: room.workDir, permission: 'read-only',
      deskRole: botId === editor ? 'editor' : 'reader', discussion, question: question.slice(0, 4000),
      instructions: room.notice, failureMessage: 'The internal review could not finish. No changes were made.',
      async directory() {
        if (!active()) return
        const index = await readEditions(rt.botOf(reader).workDir, conn.id, conn.groupQuery.chatKey)
        if (index && active()) return editionQuestion(index, question) ?? editionQuestion(index, '')
      },
    }]
  }
  return { pair, check, event, take }
}
