# Show the notification inbox

`@tasselli/sveltekit-ui` draws the inbox that [the BFF's notification routes](notifications.md) serve: a bell with the
unread count, the inbox list, and the person's settings. The components read through `createNotificationFeed` of
`/notifications`, which also holds the two live sources that tell the feed when to read again. They call the BFF with
the presentation client (`createClient()` of `@tasselli/sveltekit-presentation/client`) and never reach the backend.

## Set it up

Mount the routes of `createNotifications` under `/api/notifications` (the default `apiBase` is `/api`), then create one
feed per page and hand it to the components:

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import { untrack } from 'svelte';
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import { realtimeConnectionOptions } from '@tasselli/sveltekit-presentation/realtime-client';
  import { HubConnectionBuilder } from '@microsoft/signalr';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import NotificationBell from '@tasselli/sveltekit-ui/NotificationBell.svelte';
  import { createNotificationFeed, signalrLive } from '@tasselli/sveltekit-ui/notifications';

  let { data, children } = $props();
  // `data.auth` is the state the page was rendered with: the client writes for its person and for nobody else.
  const client = createClient({ state: untrack(() => data.auth) });

  // The relay source: the realtime client helper builds the connection, the source watches the scope on it and ends
  // it through the helper's stop.
  const live = signalrLive((events) => {
    const options = realtimeConnectionOptions('notifications', { prepare: (body) => client.prepareRealtime(body), ...events });
    const connection = new HubConnectionBuilder().withUrl(options.url, options).withAutomaticReconnect([2_000, 10_000, 30_000]).build();
    options.attach(connection);
    return { connection, stop: options.stop };
  });
  const feed = createNotificationFeed(client, { live, scope: data.scope });
</script>

<!-- The sign-in and security screens below use the client the feed reads with. -->
<UiProvider {client}>
  <header><NotificationBell {feed} /></header>
  {@render children()}
</UiProvider>
```

The client [starts from the state of the page](presentation.md#start-from-the-state-of-the-page).
Give the feed and the ceremony components one client, as above. The feed then empties the inbox as soon as that client
sees that the person signed out or changed, also when a read of [`SessionEndNotice`](ui.md#sessionendnotice) finds another
person, who signed in in another tab. A feed also empties when a read or a mark answers 401, and keeps what it
holds on any other failure. A sign-out the client does not see (another tab, a session that expired, a product that
signs out with its own call) is known only at the next read: in such a product create the feed and the bell inside
`{#key userId}`.

The bell starts the feed when it mounts and stops it when it goes; a page without a bell calls `feed.start()` in
`onMount` and releases it with the function it answers.

## The feed

`createNotificationFeed(client, options)` holds the inbox state of one scope and follows the Svelte store contract
(`$feed` or `feed.subscribe`).

| Option | Default | Purpose |
| --- | --- | --- |
| `live` | none | `signalrLive(...)` or `eventSourceLive(...)`. Without one the feed reads on start, on focus and when the page is shown again. |
| `scope` | none | Sent as `?scope=`. The product's `scope` callback on the server admits it or answers 404; without one the callback picks. |
| `spreadMs` | `2000` | After a notice or a reconnect the feed waits a random 0 to `spreadMs` and reads once, however many notices came in that time. |
| `apiBase` | `/api` | Where the BFF mounts its routes, for the reads. The writes go through the client's `operation`, which adds the client's own `apiBase`: give both the same value. |
| `pageSize` | `20` | Items per page, 1 to 50. |
| `page` | the browser's document and window | Focus and visibility, for tests. |

It reads only the count (`GET /api/notifications/unread`) unless a list is on screen: `NotificationInbox` (mounted
alone or inside the open bell) calls `showList()`, and the feed then reads the first page after each notice, keeping
the pages loaded with "Load more" below it. While the page is hidden it reads nothing and catches up once when shown.
`markRead(id)` shows the item read at once and puts it back when the BFF refuses; `markAllRead()` marks the scope;
`remove(id)` takes the item out at once and, when the BFF refuses, puts it back in its place and reads the list again, from
the first page unless the refusal is `Notifications.Mandatory`, since any other failure may hide a removal that was made;
`setScope(scope)` drops the items and watches the new scope; a write that settles after a scope change touches nothing
of the new scope, and a failed mark reads the count again. A live source that refuses the scope (`signalrLive` without
one) throws from `start()` or `setScope()` before anything changed. The state carries `items`, `unread`, `capped` (more than
999), `counted`, `listed`, `loading`, `more`, the last read's `error` and `scope`.

## Live sources

`signalrLive(build, { method, onStopped })` is the relay source (realtime hub through the BFF, see
[realtime](realtime.md)). `build(events)` gets `onReconnected`, `onSignedOut` and `onFailed` for the realtime client
helper and answers `{ connection, stop }`: the built connection, attached to the helper, and the `stop` of the helper's
options. The source ends the connection only through that `stop`, so the helper neither starts it again after the
close nor renews it later. After every connect the source invokes `Watch(scope)`, so the scope is required: the hub
has no default. `Notifications.Unavailable` sends `Watch` again after at least 2 seconds plus a growing random wait
(the hub refuses a second `Watch` within 2 seconds). `Notifications.Denied`, a sign-out or a helper that gave up
stops it for good and calls `onStopped('denied' | 'signed-out' | 'failed')`; the feed's own stop ends it the same way
without calling `onStopped`. The notice method is `inbox` (Tasselli's hub channel); `method` changes it. The Kit does
not depend on `@microsoft/signalr`.

`eventSourceLive(url, { onDenied })` is the fallback for a deployment without the relay: `url` is the stream route
(for example `/api/notifications/stream`), the scope is added as `?scope=`. Each `event: inbox` is a notice; the
browser reconnects an ended stream after the server's `retry`; a stream that failed for good (an error answer) opens
again after 2 seconds doubling up to 60 seconds, half of it random. `event: denied` closes it until the window gets
focus. On the server (and in workerd) it opens nothing.

## NotificationBell

A button with the bell glyph (`icon` name `bell`) and the unread count as a badge (`999+` when capped). The count is
in the button's name ("Notifications, 3 unread"), and a change of it after the first read is announced politely
through a `status` region. The button opens the inbox in a popover below it: a disclosure, not a modal dialog, so the
page stays usable. Tab moves from the button into the inbox, Escape closes it and puts focus back on the button, and a
press outside or focus moving to another control closes it. Following a link in it closes it.

| Prop | Default | Purpose |
| --- | --- | --- |
| `feed` | required | The feed. |
| `open` | `false` | Bindable: the popover is open. |
| `allowedOrigins`, `formatInstant`, `headingLevel`, `removable`, `item` | | Passed to the inbox. |

## NotificationInbox

The list, newest first: each item with its tone (an icon named by the tone, `kit.notice.*`), its title and text as
text (never HTML, in the item's `lang`), its time, an "Unread" mark and a "Mark as read" button. A link is checked once
more in the browser with `new URL(link, location.origin)`: a path starting with a single `/`, or an https URL without
user info on this origin or one of `allowedOrigins`; anything else shows the title without a link. Following a link
marks the item read without holding the navigation back. "Mark all as read" marks the scope, "Load more" reads the next
page. Focus stays on an item after it is marked, moves to the heading after "Mark all as read" and to the first new item
after the last page. One `status` region says what happened; a failed read says so in the `alert` region with "Try
again".

| Prop | Default | Purpose |
| --- | --- | --- |
| `feed` | required | The feed. |
| `allowedOrigins` | none | Bare https origins a link may name besides this one, as the BFF's `links.allowedOrigins`. |
| `formatInstant` | the provider's, else `Intl` | Formats `createdAt`. |
| `headingLevel` | `2` | Level of the inbox heading (2 to 6). |
| `removable` | `false` | Offers [to remove](#remove-a-notification) each notification. |
| `onFollow(item)` | none | Called when a link is followed. |
| `item` | none | A snippet that replaces the title and text of one item. |

### Remove a notification

With `removable` each item has a "Remove" button, which takes it out of the person's inbox for good, without a
confirmation. It is off by default because nothing the browser reads says whether it can work. It needs all of these:

- a host with the Tasselli release after 0.40.0;
- `notifications.remove` mounted at `/api/notifications/[id]/remove` ([the routes](notifications.md#set-it-up));
- `notificationRoutes()` in `createBff`, or a list of your own that has the new route.

Where one is missing every removal is refused, and the item comes back with the reason in it.

The item goes at once, the unread count with it. Focus moves to the next item, else to the one before, else to the heading, and
the `status` region says "Notification removed." once the host has answered. A mandatory notification that was not read
yet is refused: it comes back with "This notification is required: read it first, then remove it.", and focus returns to it
unless the person has moved on. After any other failure the list goes back to its first page; focus on an item that leaves with
it moves to the heading. An answer that arrives after the scope or the person changed is not said. When the last item shown goes and there are older ones, the list is read again.

## NotificationPreferences

The person's settings for one scope, saved one change at a time with `PUT` through the client:

- a scope selector, shown when `GET /api/notifications/scopes` answers more than one scope;
- a table of the types by channel: in the app on or off (a switch), by email right away, in the daily or weekly digest,
  or off (a select), and push on or off (a switch). The push column is there only when a type of the scope allows push, which
  needs the Tasselli release after 0.40.0, and its cell is empty for a type that does not. A mandatory type shows its values as text with "Required, cannot be turned off." and no control;
- the digest switch, the hour (0 to 23) and the weekday, with the person's time zone shown under the hour. Digest
  saves go one at a time, each with the whole setting; an edit made meanwhile is sent after, and a refused last save
  puts back the setting the server holds.

A change shows at once; a refused one is put back and explained (`Notifications.Mandatory`,
`Notifications.InvalidSetting`, `Bff.RouteRejected`). The preferences answer carries no time zone: Tasselli computes
the digest in the person's directory time zone (UTC when unknown), so the product passes it.

| Prop | Default | Purpose |
| --- | --- | --- |
| `client` | the provider's `client` | The presentation client: its `operation` sends the `PUT` with the CSRF token. |
| `scope` | none | The scope to edit first. A later change of it reads that scope; a digest edit still waiting to be sent is dropped, never saved for another scope. |
| `onScopeChange(scope)` | none | Called when the person picks another scope. |
| `timeZone` | `UTC` | The person's directory time zone (an IANA name), shown next to the hour. |
| `typeLabel(entry)` | the type key | The name of a type for the person, from the product's catalog. |
| `scopeLabel(choice)` | the backend's label | The name of a scope in the selector. |
| `headingLevel` | `2` | Level of the section headings (2 to 5). |
| `onChange()` | none | Called after a setting was saved. |

## Unsubscribe from a mail

A one-click unsubscribe from a received mail never reaches these components: it is forwarded outside SvelteKit (see
[one-click unsubscribe](notifications.md#one-click-unsubscribe)). A GET of the link answers the backend's redirect to
the product's preferences page, where `NotificationPreferences` shows the setting the unsubscribe turned off.

## Known limits

- Proven in Chromium only (`npm run test:ui`): the popover's place, Tab into it, Escape, a press outside, the polite
  count and a 320 pixel screen. No screen reader has been run.
- `signalrLive` and `eventSourceLive` are tested with a fake hub connection and a fake `EventSource`, and the contract
  test runs the feed with `eventSourceLive` over the notification stream against a Tasselli 0.32 host. Not verified for
  0.4.0: `signalrLive` through the realtime relay against Tasselli's notification hub.
- The notice method `inbox` is the name Tasselli 0.32's notification hub channel sends; a host with its own channel
  passes `method`.
- On a 320 pixel screen the settings table fits, but a long email choice is cut inside its select. With the push column
  each name takes a line of its own there, which leaves room for the English choices.

## Catalog keys

| Key | English default | Read by |
| --- | --- | --- |
| `kit.notifications.title` | Notifications | `NotificationInbox`, `NotificationBell` |
| `kit.notifications.bell_unread_one` | Notifications, {count} unread | `NotificationBell` |
| `kit.notifications.bell_unread_other` | Notifications, {count} unread | `NotificationBell` |
| `kit.notifications.bell_unread_capped` | Notifications, more than {count} unread | `NotificationBell` |
| `kit.notifications.badge_capped` | {count}+ | `NotificationBell` |
| `kit.notifications.announce_one` | {count} unread notification | `NotificationBell` |
| `kit.notifications.announce_other` | {count} unread notifications | `NotificationBell` |
| `kit.notifications.announce_capped` | More than {count} unread notifications | `NotificationBell` |
| `kit.notifications.announce_none` | No unread notifications | `NotificationBell` |
| `kit.notifications.empty` | No notifications. | `NotificationInbox` |
| `kit.notifications.loading` | Loading notifications | `NotificationInbox` |
| `kit.notifications.unread` | Unread | `NotificationInbox` |
| `kit.notifications.mark_read` | Mark as read | `NotificationInbox` |
| `kit.notifications.mark_read_label` | Mark {title} as read | `NotificationInbox` |
| `kit.notifications.mark_all_read` | Mark all as read | `NotificationInbox` |
| `kit.notifications.marked_read` | Marked as read. | `NotificationInbox` |
| `kit.notifications.marked_all_read` | All notifications are marked as read. | `NotificationInbox` |
| `kit.notifications.remove` | Remove | `NotificationInbox` |
| `kit.notifications.remove_label` | Remove {title} | `NotificationInbox` |
| `kit.notifications.removed` | Notification removed. | `NotificationInbox` |
| `kit.notifications.remove_failed` | The notification could not be removed. | `NotificationInbox`, for a 404 |
| `kit.notifications.remove_unread` | This notification is required: read it first, then remove it. | `NotificationInbox`, for `Notifications.Mandatory` |
| `kit.notifications.load_more` | Load more | `NotificationInbox` |
| `kit.notifications.failed` | The notifications could not be loaded. | `NotificationInbox` |
| `kit.notifications.retry` | Try again | `NotificationInbox` |
| `kit.notifications.not_found` | These notifications are not available. | `Bff.RouteRejected`, `Notifications.NotFound` |
| `kit.notifications.sign_in` | Sign in to see your notifications. | `Bff.SignInRequired` |
| `kit.notifications.preferences_loading` | Loading the settings | `NotificationPreferences` |
| `kit.notifications.scope` | Settings for | `NotificationPreferences` |
| `kit.notifications.types_title` | What you are notified about | `NotificationPreferences` |
| `kit.notifications.column_type` | Notification | `NotificationPreferences` |
| `kit.notifications.column_in_app` | In the app | `NotificationPreferences` |
| `kit.notifications.column_mail` | By email | `NotificationPreferences` |
| `kit.notifications.column_push` | Push | `NotificationPreferences` |
| `kit.notifications.in_app_label` | {type} in the app | `NotificationPreferences` |
| `kit.notifications.mail_label` | {type} by email | `NotificationPreferences` |
| `kit.notifications.push_label` | {type} by push | `NotificationPreferences` |
| `kit.notifications.in_app_on` | On | `NotificationPreferences` |
| `kit.notifications.in_app_off` | Off | `NotificationPreferences` |
| `kit.notifications.mail_immediate` | Right away | `NotificationPreferences` |
| `kit.notifications.mail_daily` | Daily digest | `NotificationPreferences` |
| `kit.notifications.mail_weekly` | Weekly digest | `NotificationPreferences` |
| `kit.notifications.mail_off` | Off | `NotificationPreferences` |
| `kit.notifications.push_on` | On | `NotificationPreferences` |
| `kit.notifications.push_off` | Off | `NotificationPreferences` |
| `kit.notifications.mandatory` | Required, cannot be turned off. | `NotificationPreferences` |
| `kit.notifications.no_types` | There is nothing to set up here. | `NotificationPreferences` |
| `kit.notifications.digest_title` | Digest | `NotificationPreferences` |
| `kit.notifications.digest_enabled` | Send digests | `NotificationPreferences` |
| `kit.notifications.digest_enabled_text` | Notifications set to a daily or weekly digest arrive together in one email. | `NotificationPreferences` |
| `kit.notifications.digest_hour` | Time of the digest | `NotificationPreferences` |
| `kit.notifications.digest_weekday` | Day of the weekly digest | `NotificationPreferences` |
| `kit.notifications.time_zone` | Times are in the {zone} time zone. | `NotificationPreferences` |
| `kit.notifications.weekday_1` | Monday | `NotificationPreferences` |
| `kit.notifications.weekday_2` | Tuesday | `NotificationPreferences` |
| `kit.notifications.weekday_3` | Wednesday | `NotificationPreferences` |
| `kit.notifications.weekday_4` | Thursday | `NotificationPreferences` |
| `kit.notifications.weekday_5` | Friday | `NotificationPreferences` |
| `kit.notifications.weekday_6` | Saturday | `NotificationPreferences` |
| `kit.notifications.weekday_7` | Sunday | `NotificationPreferences` |
| `kit.notifications.saving` | Saving | `NotificationPreferences` |
| `kit.notifications.saved` | Saved. | `NotificationPreferences` |
| `kit.notifications.mandatory_refused` | This notification is required and cannot be changed. | `Notifications.Mandatory` |
| `kit.notifications.invalid_setting` | That choice is not available for this notification. | `Notifications.InvalidSetting` |
| `kit.notifications.preferences_failed` | The settings could not be loaded. | `NotificationPreferences` |
