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

## Reports delivered by a separate publisher

An owner can opt in by exporting a restricted `.wecom-daily.json` into the dedicated Bot's folder. The publisher writes the file atomically only after the group accepts both attachments. Export only the public table of contents and short excerpts, never local paths, full sources, receipts, member IDs or private chat histories. The group and connection must match the publisher's intended audience. Reconfirm that association if either changes.

The version 1 file contains `audience` (the hex SHA-256 digest of UTF-8 `JSON.stringify(['wecom-edition-v1', connectionId, chatKey])`), `issues` (up to seven, newest first), and `plan` with the effective date `from`, retained `topics` and `retired` topics. Each issue records its Shanghai date `day`, page count `pages`, and an ordered list of `sections` containing `topic`, `title`, `summary` and one-based starting `page`. The audience tag prevents accidental cross-group reuse. It does not authenticate the writer. Keep the folder writable only by trusted processes.

The host validates the file on each authenticated mention. Ordinary questions can use a small current directory. For a reference to a report, Codex receives the selected issue, page ranges, recent column order and approved plan as data. Short column numbers are resolved against the actual issue, even if the order changes. A follow-up may reuse that same member's section selection during the existing 15-minute window. Missing issues require clarification. A scheduled lookup receives none of this data.

Editorial requests omit the subscription tools. Changes to the shared publication still require a separate owner action. Explicit subscription requests continue to use the sender's own eight-character reference. This routing does not sandbox a full-access CLI. The operating-system permission considerations above still apply.

## Internal editorial room

After binding the public group, the owner may call the DS Bot channel endpoint `create-edition-room` with `editor` and `reader` Bot IDs, a unique `name` and a short `notice`. The editor uses local Codex. The reader must be the private local Codex Bot bound to that WeCom group. Only one such room is allowed for a reader. Creation does not send a greeting or create a reminder.

Both identities have separate room sessions. The editor leads and both respond by default. An explicit mention selects one speaker. The input includes the notice, up to twelve recent room lines and confirmed report information. Private-chat briefs, attachments, execution environments, web search, subscription tools and team MCPs are excluded. The room has a separate read-only working directory. It cannot be bound to an IM chat or used as a publication target. The existing editor schedule and authenticated WeCom mention route continue independently.

The owner can rename the room, edit its notice or change the reply mode. Membership, lead, directory and permissions are fixed. Delete the room before changing either member’s role in this pairing. Ordinary groups continue to reject private Bots.
