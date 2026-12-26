# A dedicated WeCom group for public queries

The owner can assign an unused private local Codex Bot to answer mentions in one WeCom group. Its members can look up a topic now or ask for updates on a schedule. Ordinary IM connections keep their existing pairing and approval behavior.

## Connecting a group

1. Limit the WeCom application's audience to the intended members. Keep this list current when membership changes. The platform supplies the sender identity and controls who can use the application.
2. Choose a non-main private Bot with its own folder, no other connections or tasks, and an explicit Codex permission preset. Use read-only for a lookup service. Full access allows members to trigger local commands, file changes, network connections and use of connected accounts. Choose it only for trusted people. A separate thread and a private Bot do not restrict operating-system access.
3. Add the WeCom connection and opt in through the owner's DS Bot API with `im-update` and `{ id, groupQuery: true }`. Confirm the flag in the reply before inviting members to mention it.
4. Ask for one mention in the intended group. Verify the fresh request against that chat. Approve with `im-pair` and `{ id, senderId, chatKey, title, allow: true, groupQuery: true }`. This pins the chat key. The ordinary direct-message pairing list stays empty.
5. Check a second mention. Only a final answer goes back to this group. Direct messages, other groups, approval cards and unrelated desktop activity have no delivery route here.

To stop group delivery, disable the connection. Before permanently removing it or changing the deployment, review and retire its subscriptions in DS Bot. Disabling delivery leaves the underlying schedules in place.

## Requests and subscriptions

The host queues each mention as a DSH prompt and matches its one-use request ID against the actual user event. Each question uses a fresh Codex thread with the configured model, effort and permission. The previous exchange from the same sender is available in memory for 15 minutes. The model gets no DS Bot transcript or team MCP. Native live web search and the existing public search provider are available for current information.

For a request such as “Every weekday at 09:00, check the project's release notes”, the Bot can list that sender's subscriptions, register a timed public query, and report the verified next time and short reference. Supported times are once, daily, weekly and fixed minute intervals. Daily and weekly times use Asia/Shanghai. A cancellation needs the sender's own reference in the message. These checks apply to the subscription tools. They cannot constrain a full-access process.

The host stores ownership and topic alongside the connection. A scheduled message carries an opaque reference. Only a registered reference in a scheduler event can start a report. Scheduled runs receive the search tools and no subscription tools. Missing or disabled connections suppress delivery. The desktop host must be running and connected for delivery.
