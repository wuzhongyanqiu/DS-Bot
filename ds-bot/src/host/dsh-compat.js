// Scope every lookup to this Agent. Since DSH 0.3 getAll returns the
// selected tool definitions, not schemas to splice into a captured step.
export function visibleToolNames(tools, agent) {
  const entries = typeof tools?.getAll === 'function' ? tools.getAll(agent) : tools?.schemas?.(agent)
  return new Set((entries ?? []).map(tool => tool.name))
}

// Keep the service as receiver and pass the caller's one cancellation
// budget to every page. A read failure is not a reason to retry the alias.
export function sessionPage(controller, request, signal) {
  return typeof controller.events === 'function'
    ? controller.events(request, signal)
    : controller.page(request, signal)
}

// Workspace directories belong to environments on DSH 0.4. Never replace
// a missing environment with the process working directory.
export function workspaceFolder(registry, workspace) {
  if (!workspace) return
  if (workspace.defaultEnvironmentId === undefined) return workspace.path
  try {
    return registry.environments?.mainDirectory(workspace.defaultEnvironmentId)
  } catch { return undefined }
}

// The 0.4 query service lends a disposable observation. Copy the event
// array before releasing it. This path never starts a cold agent.
export async function sessionHistory(ctx, id, signal) {
  const controller = ctx.sessionController
  if (typeof controller?.inspect === 'function') {
    const log = await controller.inspect(id, signal)
    return Array.isArray(log?.events) ? log.events : undefined
  }
  const query = ctx.get?.('sessionQuery')
  if (typeof query?.observeSession !== 'function') return
  const view = await query.observeSession(id, { signal, projectionMode: 'none' })
  try {
    return Array.isArray(view?.events) ? [...view.events] : undefined
  } finally {
    view?.[Symbol.dispose]?.()
  }
}
