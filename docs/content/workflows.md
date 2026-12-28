# Let an administrator draw workflows

With the workflows of Tasselli (RFC 0023, not released yet) an administrator draws the states an entity goes through and
the transitions between them, and the host follows the published drawing at run time. The host maps the routes that manage
them (`MapTasselliWorkflows`); the browser reaches them only through the BFF:

- `createWorkflows` from `@tasselli/sveltekit-bff/workflows` gives one route handler per route.
- `WorkflowEditor` from `@tasselli/sveltekit-ui/WorkflowEditor.svelte` is the screen of the administrator.
- `WorkflowActions` from `@tasselli/sveltekit-ui/WorkflowActions.svelte` shows the state of one entity and its buttons, on
  a page of the product.

A product that does not use workflows changes nothing: the modules are imported only where they are used, and the BFF
accepts no workflow route until `workflowRoutes()` is in its routes.

## Set it up

```ts
// src/lib/server/bff.ts
import { createBff } from '@tasselli/sveltekit-bff';
import { createWorkflows, workflowRoutes } from '@tasselli/sveltekit-bff/workflows';

export const bff = createBff({ config, store, product, routes: [...productRoutes, ...workflowRoutes()] });

export const workflows = createWorkflows(bff, {
  // The scope of the signed-in person. One the browser names (?scope=) is used only when this admits it.
  scope: (event, context) => context.product.tenantScope,
});
```

```ts
// src/routes/api/workflows/+server.ts: GET list, POST create
export const GET = workflows.list;
export const POST = workflows.create;
// src/routes/api/workflows/kinds/+server.ts
export const GET = workflows.kinds;
// src/routes/api/workflows/[id]/+server.ts
export const GET = workflows.get;
// src/routes/api/workflows/[id]/draft/+server.ts: PUT, DELETE
export const PUT = workflows.saveDraft;
export const DELETE = workflows.discardDraft;
// src/routes/api/workflows/[id]/publish/+server.ts
export const POST = workflows.publish;
// src/routes/api/workflows/[id]/versions/+server.ts
export const GET = workflows.versions;
// src/routes/api/workflows/[id]/versions/[number]/+server.ts
export const GET = workflows.version;
```

`scope` is required and has no default. `upstream` (default `/workflows`) is the prefix the host mapped the routes at; give
the same value to `workflowRoutes`. `createWorkflows` throws `TypeError` without a `scope` callback, for an `upstream` that
is not a safe backend path, and for a BFF whose routes do not include `workflowRoutes(upstream)`.

The answers are rebuilt from checked fields, with one exception: a definition passes as it is, so a member that this
version of the Kit does not know survives. The problems of a definition keep their code, path and `max`; the description of
the host, which is English and for a log, is dropped.

### Step-up and confirmation at the publication

Publishing changes what everybody can do. A host may ask for a step-up or an action confirmation there. Tell the BFF with
`stepUp: true` or `confirm: true`; the two exclude each other. With `confirm`, put `actionConfirmation()` in the ceremony
table, as [webhooks do](webhooks.md#action-confirmation-on-the-changes), and pass `confirm` to the screen. A step-up goes to
the provider's handler and needs no prop.

## The editor

```svelte
<script lang="ts">
  import WorkflowEditor from '@tasselli/sveltekit-ui/WorkflowEditor.svelte';
  const kinds = { ticket: 'Tickets' };
  const permissions = { 'tickets.close': 'Close tickets' };
</script>

<WorkflowEditor kindLabel={(kind) => kinds[kind]} permissionLabel={(permission) => permissions[permission]} />
```

| Prop | Default | Meaning |
| --- | --- | --- |
| `client` | the provider's | The BFF client. |
| `scope` | none | Sent as `?scope=`. Another scope loads its own workflows and drops unsaved work without a question: ask before you change it, with `onDirty`. |
| `kind`, `variant` | the first kind, no variant | What to open first. |
| `kindLabel`, `permissionLabel`, `webhookLabel` | the key | Names for the person: the host sends only the keys. |
| `describe` | the host's words | The description of a mark, a trigger or an action in the person's language, by `(what, key, description)`. |
| `locale` | the document's | The language of the names in the lists and the diagram. |
| `formatInstant` | the provider's | Formats the dates of the versions. |
| `headingLevel` | 2 | 2 to 4. The sections are one level below. |
| `onChange` | none | Called after every write that succeeded. |
| `onDirty` | none | Called with `true` when leaving begins to lose work, and with `false` when it no longer does. |
| `confirm` | `false` | The BFF confirms the publication. |

The lists are the editor, and work with the keyboard alone. The diagram beside them is drawn from the same definition and
only shows; a screen reader gets it as a list of the states, each with where it leads.

- **Nothing is sent while the person types.** "Save draft" sends the whole definition with the revision it was read with.
  "Publish" saves first when something is unsaved, and stops when the host finds problems.
- **Problems** are shown at their place, and listed above with a link to each. A draft with problems can be saved, not
  published. Changing a place removes its problem until the next save.
- **Somebody else's draft is never overwritten.** When the revision is old the host refuses the write; the screen says so
  and keeps what is on it. "Read again" shows the latest and keeps the person's own drawing aside, and they can go back and
  forth before they save one. Saving, discarding or leaving drops what is aside.
- **What the host does not offer is not shown**: no mail without a sender of mail, no roles without the interface that
  names them. What a definition already names and the host no longer offers stays in the page, with its problem, so that it
  can be taken away.
- **Conditions can be passed with a reason** when the host has the audit trail, which keeps the reasons. Under the conditions
  the administrator checks "Can be passed with a reason" and chooses who may; each of them must also be among those who may
  make the transition. Removing the last condition takes this away with it.
- **A published state can be retired, not removed.** An earlier version used as a draft gets the states published since as
  retired ones.
- **A workflow somebody else removed** (a variant that was never published) keeps its drawing on the page: create the
  workflow again and show it there.
- **A publication whose answer was lost** is not sent twice: the page says so and reads the version in force.
- **Keys** are made from the name, can change until they are published, and are fixed afterwards. While a key is refused
  nothing is saved, published or closed.
- Unsaved changes are asked about before another workflow opens, and by the browser before the page goes away. A
  navigation inside SvelteKit is the product's to ask about, with `onDirty`:

```svelte
<script lang="ts">
  import { beforeNavigate } from '$app/navigation';
  import WorkflowEditor from '@tasselli/sveltekit-ui/WorkflowEditor.svelte';
  let dirty = false;
  // A navigation that unloads the page already raises the browser's question.
  beforeNavigate((navigation) => {
    if (dirty && !navigation.willUnload && !confirm('Leave without saving the workflow?')) navigation.cancel();
  });
</script>

<WorkflowEditor onDirty={(value) => (dirty = value)} />
```

A value of type instant is entered in the time zone of the browser and stored in UTC. A number beyond the precision of a
JavaScript number changes when the definition is edited in a browser.

## The buttons of an entity

The host has no route for the moves of an entity: the product writes one, which knows the entity and who may read it, and
answers with what `IWorkflows.ViewAsync` returned. Give `ViewAsync` the language of the person: the names of the states and
the transitions, and the message of a refused one, come in that language and the Kit shows them as they are.

```svelte
<script lang="ts">
  import WorkflowActions from '@tasselli/sveltekit-ui/WorkflowActions.svelte';
  import { getUiContext } from '@tasselli/sveltekit-ui/context';
  let { data } = $props();
  // The client of the `UiProvider`, which knows whose page this is.
  const client = getUiContext().client!;
</script>

<!-- SvelteKit keeps the page and changes `data` when a link leads to another ticket: the key gives each its own buttons,
     and the addresses are built when they are used. -->
{#key data.ticket.id}
  <WorkflowActions
    item={data.ticket.id}
    view={data.workflow}
    onMove={(transition, from, reason) =>
      client.operation(`/tickets/${data.ticket.id}/moves`, { transition: transition.key, from: from.key, reason }, { method: 'POST' })}
    onReload={() => client.get(`/api/tickets/${data.ticket.id}/workflow`)}
  />
{/key}
```

| Prop | Default | Meaning |
| --- | --- | --- |
| `view` | required | The `WorkflowView` as the route answered it. Bindable. With another `view` in its place, whatever a move or a reading for the one before still answers is dropped, a failure included, unless `item` and the state are the same. |
| `onMove` | required | Makes the move, called with the transition and the state on the page, and with the reason when the person wrote one. Answer the new view, or nothing with an `onReload`. |
| `onReload` | none | Reads the view again and answers it. |
| `item` | none | The id of the entity, which the view does not carry: see the step-up below. |
| `disabled` | `false` | Locks the buttons. |
| `label` | `kit.workflows.actions_label` | Names the group for assistive technology. |

- Answer the view, do not replace it: when a callback changes `view` itself, for example with `invalidateAll`, the buttons
  follow it but the page does not say that the move was made, or why it was not.
- A move that was made is never shown as a failure. When its answer is no view and the reading after it fails, the page says
  that the entity was moved, locks the buttons of the state before and offers to read again.
- A button whose conditions are not met stays, with the message of the transition beside it, and does nothing.
- Where the view says `canOverride`, that button opens a dialog instead: the message, a required reason of 1,000 characters at
  most, and the move. The route takes `reason` from the body and gives it to `IWorkflows.MoveAsync`. An `onMove` that leaves it
  out still works for every other move, and this one is refused with `Workflows.ConditionNotMet`. The reason is free text of a
  person: keep it out of addresses and logs. A failure that can be tried again keeps it in the dialog. It is dropped, and the
  dialog closes, when the page shows another `item` or state, or no longer offers
  the transition; without `item`, with any other `view`. A step-up at a provider
  that takes the page away loses it.
- `Workflows.Changed` and `Workflows.OtherState` mean that somebody else moved the entity first: the view is read again and
  the page says in which state it is now. The move is not sent again.
- `MoveAsync` checks the transition against the state the entity has now, not against the one the person saw. A transition
  from any state, or from several, can still be allowed after somebody else moved the entity. Send `from`, and answer 409
  `Workflows.OtherState` in the route when it is not the state of the entity.
- A move that needs a step-up goes to the provider's handler and is sent once more, if the page still shows the same `item` in
  the same state. Otherwise the page says that it changed, and the person presses again. Without `item` any other `view` stops
  the move, so give it when the page reads its data again by itself or after a step-up.
- The buttons are an offer. The host decides every move again.

`readWorkflowView(value)` from `/workflows` reads the view: the category as the number or the name of the .NET enum, or as
in a definition. It throws `TypeError` for another shape.

## Without the screen

`workflowApi(client, { scope, apiBase })` from `@tasselli/sveltekit-ui/workflows` has one typed call per handler: `kinds`,
`list`, `create`, `get`, `saveDraft`, `discardDraft`, `publish`, `versions` and `version`. `apiBase` is `/api` by default.
On 422 `Workflows.Invalid` read the workflow again: its draft carries the problems.

| Code | Meaning |
| --- | --- |
| `Workflows.DraftChanged` (409) | The revision is old: somebody else wrote since. |
| `Workflows.Invalid` (422) | The draft has problems and was not published. |
| `Workflows.LimitReached` (409) | The scope has all the workflows it may have. |
| `Workflows.NotConfigured` (409) | No published workflow to copy, or to follow. |
| `Workflows.NotFound` (404) | No such workflow in this scope. |
| `Workflows.InvalidRequest` (400) | The host could not read the request. |
| `Workflows.Changed`, `Workflows.OtherState` (409) | Somebody else moved the entity first. |
| `Workflows.ConditionNotMet` (409) | The conditions of the transition are not met. |
| `Workflows.ReasonTooLong` (422) | The reason has more than 1,000 characters. |
| `Workflows.NotAllowed` (403) | The person may not make the transition. |
| `Workflows.Broken` (409) | The published workflow no longer fits the application. |

## Messages

| Key | English | Read by |
| --- | --- | --- |
| `kit.workflows.title` | Workflows | `WorkflowEditor` |
| `kit.workflows.intro` | Draw the states an item goes through, and what moves it from one to the next. A saved draft changes nothing until you publish it. | `WorkflowEditor` |
| `kit.workflows.kind` | Workflow of | `WorkflowEditor` |
| `kit.workflows.variant` | Variant | `WorkflowEditor` |
| `kit.workflows.variant_shared` | Every variant without its own | `WorkflowEditor` |
| `kit.workflows.variant_own` | {name} (own workflow) | `WorkflowEditor` |
| `kit.workflows.none` | There is no workflow here yet. The application creates the first one. | `WorkflowEditor` |
| `kit.workflows.uses_shared` | This variant uses the shared workflow. Give it its own to change it without changing the others. | `WorkflowEditor` |
| `kit.workflows.create` | Give it its own workflow | `WorkflowEditor` |
| `kit.workflows.created` | Created as a draft, copied from the shared workflow. | `WorkflowEditor` |
| `kit.workflows.retry` | Try again | `WorkflowEditor` |
| `kit.workflows.version_of` | Version {number} in force since {date} | `WorkflowEditor` |
| `kit.workflows.never_published` | Never published | `WorkflowEditor` |
| `kit.workflows.has_draft` | Draft | `WorkflowEditor` |
| `kit.workflows.unsaved` | Unsaved changes | `WorkflowEditor` |
| `kit.workflows.nameless` | No name | `WorkflowEditor` |
| `kit.workflows.conflict` | This workflow changed after you opened it, so nothing was saved or published. Read it again to see it as it is now. | `WorkflowEditor` |
| `kit.workflows.conflict_own` | This workflow changed after you opened it. Your changes are still here and were not saved. Read it again to see it as it is now: yours are kept aside. | `WorkflowEditor` |
| `kit.workflows.gone` | This workflow is not there any more. | `WorkflowEditor` |
| `kit.workflows.gone_text` | This workflow was removed after you opened it. Your drawing is kept until you leave: create the workflow again, then show it. | `WorkflowEditor` |
| `kit.workflows.read_again` | Read again | `WorkflowEditor`, `WorkflowActions` |
| `kit.workflows.read_done` | This is the workflow as it is now. | `WorkflowEditor` |
| `kit.workflows.aside` | On the screen: {name}. The other drawings are kept until you save one or leave. | `WorkflowEditor` |
| `kit.workflows.aside_show` | Show: {name} | `WorkflowEditor` |
| `kit.workflows.on_screen` | On the screen: {name}. | `WorkflowEditor` |
| `kit.workflows.source_own` | my changes | `WorkflowEditor` |
| `kit.workflows.source_latest` | the latest saved | `WorkflowEditor` |
| `kit.workflows.source_removed` | the removed workflow | `WorkflowEditor` |
| `kit.workflows.source_version` | version {number}, not saved | `WorkflowEditor` |
| `kit.workflows.source_numbered` | {name} ({number}) | `WorkflowEditor` |
| `kit.workflows.problems_one` | {count} problem | `WorkflowEditor` |
| `kit.workflows.problems_other` | {count} problems | `WorkflowEditor` |
| `kit.workflows.problems_text` | The draft can be saved as it is, and published once these are settled. | `WorkflowEditor` |
| `kit.workflows.problems_in_force` | The version in force no longer fits what the application offers. Settle these and publish again. | `WorkflowEditor` |
| `kit.workflows.whole` | The whole workflow | `WorkflowEditor` |
| `kit.workflows.place_state` | State {name} | `WorkflowEditor` |
| `kit.workflows.place_transition` | Transition {name} | `WorkflowEditor` |
| `kit.workflows.languages` | Languages | `WorkflowEditor` |
| `kit.workflows.languages_text` | Names and messages are written in each of these. A person whose language is missing reads the first. | `WorkflowEditor` |
| `kit.workflows.language_first` | Read when a text is missing in another language | `WorkflowEditor` |
| `kit.workflows.language_make_first` | Make first | `WorkflowEditor` |
| `kit.workflows.language_make_first_label` | Make {name} the first language | `WorkflowEditor` |
| `kit.workflows.language_first_done` | {name} is now the first language. | `WorkflowEditor` |
| `kit.workflows.language_add` | Add a language | `WorkflowEditor` |
| `kit.workflows.language_hint` | A language tag, such as en or pt-BR | `WorkflowEditor` |
| `kit.workflows.language_invalid` | Enter a language tag such as en or pt-BR. | `WorkflowEditor` |
| `kit.workflows.language_remove_title` | Remove {name}? | `WorkflowEditor` |
| `kit.workflows.language_remove_text` | This also removes the texts written in it: {count}. Nothing is saved until you save the draft. | `WorkflowEditor` |
| `kit.workflows.states` | States | `WorkflowEditor` |
| `kit.workflows.states_text` | In the order people see them. A state that was published can be retired, not removed, because items may still be in it. | `WorkflowEditor` |
| `kit.workflows.states_missing` | These published states are missing: {names}. Items may still be in them. | `WorkflowEditor` |
| `kit.workflows.states_bring_back` | Bring them back as retired | `WorkflowEditor` |
| `kit.workflows.state_new` | Name of the new state | `WorkflowEditor` |
| `kit.workflows.state_add` | Add state | `WorkflowEditor` |
| `kit.workflows.is_start` | start | `WorkflowEditor` |
| `kit.workflows.is_retired` | retired | `WorkflowEditor` |
| `kit.workflows.name` | Name | `WorkflowEditor` |
| `kit.workflows.category` | Category | `WorkflowEditor` |
| `kit.workflows.category_to_do` | To do | `WorkflowEditor` |
| `kit.workflows.category_in_progress` | In progress | `WorkflowEditor` |
| `kit.workflows.category_done` | Done | `WorkflowEditor` |
| `kit.workflows.category_hint` | Tells the application what the state means, whatever its name. | `WorkflowEditor` |
| `kit.workflows.marks` | Marks | `WorkflowEditor` |
| `kit.workflows.mark_add` | Add a mark | `WorkflowEditor` |
| `kit.workflows.marks_hint` | Meanings the application knows and acts on. | `WorkflowEditor` |
| `kit.workflows.retired` | Retired | `WorkflowEditor` |
| `kit.workflows.retired_hint` | Nothing enters it any more. Items already in it stay and can leave. | `WorkflowEditor` |
| `kit.workflows.key` | Key | `WorkflowEditor` |
| `kit.workflows.key_hint` | How the application calls it. It cannot change once published. | `WorkflowEditor` |
| `kit.workflows.key_fixed` | Published, so it cannot change. | `WorkflowEditor` |
| `kit.workflows.key_refused` | Correct the key first, or put the old one back. | `WorkflowEditor` |
| `kit.workflows.start` | Start | `WorkflowEditor` |
| `kit.workflows.start_state` | New items start in | `WorkflowEditor` |
| `kit.workflows.start_effects` | What happens when an item is created: | `WorkflowEditor` |
| `kit.workflows.transitions` | Transitions | `WorkflowEditor` |
| `kit.workflows.transitions_text` | Each is a button for the people who may use it. | `WorkflowEditor` |
| `kit.workflows.transitions_text_trigger` | Each is a button for the people who may use it, or a move the application makes when something happens. | `WorkflowEditor` |
| `kit.workflows.transition_new` | Name of the new transition | `WorkflowEditor` |
| `kit.workflows.transition_add` | Add transition | `WorkflowEditor` |
| `kit.workflows.transition_name_hint` | The words on the button. | `WorkflowEditor` |
| `kit.workflows.route` | From {from} to {to} | `WorkflowEditor` |
| `kit.workflows.any_state` | any state | `WorkflowEditor` |
| `kit.workflows.and_more` | {names} and {count} more | `WorkflowEditor` |
| `kit.workflows.from` | From | `WorkflowEditor` |
| `kit.workflows.from_add` | Add a state to leave from | `WorkflowEditor` |
| `kit.workflows.from_any` | From any state | `WorkflowEditor` |
| `kit.workflows.to` | To | `WorkflowEditor` |
| `kit.workflows.who` | Who may make it | `WorkflowEditor` |
| `kit.workflows.who_add` | Add who may make it | `WorkflowEditor` |
| `kit.workflows.who_hint` | One of these is enough. | `WorkflowEditor` |
| `kit.workflows.who_hint_trigger` | One of these is enough. Leave it empty when only the application makes the move. | `WorkflowEditor` |
| `kit.workflows.who_everyone` | Everyone who can see the item | `WorkflowEditor` |
| `kit.workflows.who_person` | The person in {name} | `WorkflowEditor` |
| `kit.workflows.who_role` | Role: {name} | `WorkflowEditor` |
| `kit.workflows.who_permission` | Permission: {name} | `WorkflowEditor` |
| `kit.workflows.trigger` | Made by the application when | `WorkflowEditor` |
| `kit.workflows.trigger_none` | Never, only by a person | `WorkflowEditor` |
| `kit.workflows.trigger_hint` | The conditions count for this too. | `WorkflowEditor` |
| `kit.workflows.conditions` | Conditions | `WorkflowEditor` |
| `kit.workflows.conditions_none` | No conditions: it is always possible. | `WorkflowEditor` |
| `kit.workflows.condition_add` | Add a condition | `WorkflowEditor` |
| `kit.workflows.condition_remove` | Remove the condition | `WorkflowEditor` |
| `kit.workflows.condition_removed` | Condition removed. | `WorkflowEditor` |
| `kit.workflows.conditions_remove` | Remove all the conditions | `WorkflowEditor` |
| `kit.workflows.condition_field` | Field | `WorkflowEditor` |
| `kit.workflows.condition_operator` | Comparison | `WorkflowEditor` |
| `kit.workflows.condition_value` | Value | `WorkflowEditor` |
| `kit.workflows.condition_amount` | Amount | `WorkflowEditor` |
| `kit.workflows.condition_unit` | Unit | `WorkflowEditor` |
| `kit.workflows.group` | How the conditions count | `WorkflowEditor` |
| `kit.workflows.group_all` | All of these are true | `WorkflowEditor` |
| `kit.workflows.group_any` | At least one of these is true | `WorkflowEditor` |
| `kit.workflows.group_add` | Add a group | `WorkflowEditor` |
| `kit.workflows.group_remove` | Remove the group | `WorkflowEditor` |
| `kit.workflows.option_add` | Add an option | `WorkflowEditor` |
| `kit.workflows.own_time` | In your own time zone | `WorkflowEditor` |
| `kit.workflows.empty_fails` | An empty field does not pass this comparison. | `WorkflowEditor` |
| `kit.workflows.op_empty` | is empty | `WorkflowEditor` |
| `kit.workflows.op_not_empty` | is not empty | `WorkflowEditor` |
| `kit.workflows.op_equal` | is equal to | `WorkflowEditor` |
| `kit.workflows.op_not_equal` | is different from | `WorkflowEditor` |
| `kit.workflows.op_contains` | contains | `WorkflowEditor` |
| `kit.workflows.op_starts_with` | starts with | `WorkflowEditor` |
| `kit.workflows.op_less` | is less than | `WorkflowEditor` |
| `kit.workflows.op_at_most` | is at most | `WorkflowEditor` |
| `kit.workflows.op_more` | is more than | `WorkflowEditor` |
| `kit.workflows.op_at_least` | is at least | `WorkflowEditor` |
| `kit.workflows.op_yes` | is yes | `WorkflowEditor` |
| `kit.workflows.op_no` | is no | `WorkflowEditor` |
| `kit.workflows.op_before` | is before | `WorkflowEditor` |
| `kit.workflows.op_after` | is after | `WorkflowEditor` |
| `kit.workflows.op_on` | is on | `WorkflowEditor` |
| `kit.workflows.op_older_than` | is longer ago than | `WorkflowEditor` |
| `kit.workflows.op_within` | is no further from now than | `WorkflowEditor` |
| `kit.workflows.op_one_of` | is one of | `WorkflowEditor` |
| `kit.workflows.op_any_of` | has at least one of | `WorkflowEditor` |
| `kit.workflows.op_all_of` | has all of | `WorkflowEditor` |
| `kit.workflows.op_none_of` | is none of | `WorkflowEditor` |
| `kit.workflows.op_actor` | is the person making the move | `WorkflowEditor` |
| `kit.workflows.op_not_actor` | is not the person making the move | `WorkflowEditor` |
| `kit.workflows.unit_minutes` | Minutes | `WorkflowEditor` |
| `kit.workflows.unit_hours` | Hours | `WorkflowEditor` |
| `kit.workflows.unit_days` | Days | `WorkflowEditor` |
| `kit.workflows.unit_weeks` | Weeks | `WorkflowEditor` |
| `kit.workflows.message` | Message when the conditions are not met | `WorkflowEditor` |
| `kit.workflows.message_hint` | Shown beside the button. Say what is missing. | `WorkflowEditor` |
| `kit.workflows.override` | Can be passed with a reason | `WorkflowEditor` |
| `kit.workflows.override_hint` | When the conditions are not met, some people may still make the move. The reason they write is kept in the audit trail. | `WorkflowEditor` |
| `kit.workflows.override_who` | Who may pass the conditions | `WorkflowEditor` |
| `kit.workflows.override_who_add` | Add who may pass the conditions | `WorkflowEditor` |
| `kit.workflows.override_who_hint` | One of these is enough. They must also be among those who may make the transition. | `WorkflowEditor` |
| `kit.workflows.effects` | What happens after | `WorkflowEditor` |
| `kit.workflows.effects_none` | The application offers nothing to do here. | `WorkflowEditor` |
| `kit.workflows.effect_add` | Add something that happens | `WorkflowEditor` |
| `kit.workflows.effect_label` | {number}. {name} | `WorkflowEditor` |
| `kit.workflows.effect_notify` | Notification | `WorkflowEditor` |
| `kit.workflows.effect_mail` | Email | `WorkflowEditor` |
| `kit.workflows.effect_webhook` | Webhook | `WorkflowEditor` |
| `kit.workflows.effect_action` | Action of the application | `WorkflowEditor` |
| `kit.workflows.effect_unknown` | Something this page does not know | `WorkflowEditor` |
| `kit.workflows.recipients` | Who is told | `WorkflowEditor` |
| `kit.workflows.recipient_add` | Add who is told | `WorkflowEditor` |
| `kit.workflows.recipients_hint` | The person who makes the move is not told. | `WorkflowEditor` |
| `kit.workflows.mail_to` | Send to the address in | `WorkflowEditor` |
| `kit.workflows.text_title` | Subject | `WorkflowEditor` |
| `kit.workflows.text_body` | Text | `WorkflowEditor` |
| `kit.workflows.braces_hint` | For a brace in the text, write it twice: {example} or {other}. | `WorkflowEditor` |
| `kit.workflows.placeholder` | Value from the item | `WorkflowEditor` |
| `kit.workflows.placeholder_choose` | Choose a value | `WorkflowEditor` |
| `kit.workflows.placeholder_from` | State before | `WorkflowEditor` |
| `kit.workflows.placeholder_to` | State after | `WorkflowEditor` |
| `kit.workflows.placeholder_insert` | Insert | `WorkflowEditor` |
| `kit.workflows.placeholder_insert_label` | Insert the value into: {name} | `WorkflowEditor` |
| `kit.workflows.webhook_type` | Webhook type | `WorkflowEditor` |
| `kit.workflows.action` | Action | `WorkflowEditor` |
| `kit.workflows.action_permission` | Every move that runs this needs the permission: {name}. So does a move that the application makes. | `WorkflowEditor` |
| `kit.workflows.diagram` | Diagram | `WorkflowEditor` |
| `kit.workflows.outline_move` | {name} leads to {to} | `WorkflowEditor` |
| `kit.workflows.outline_end` | nothing leads out of it | `WorkflowEditor` |
| `kit.workflows.edit` | Edit | `WorkflowEditor` |
| `kit.workflows.edit_label` | Edit {name} | `WorkflowEditor` |
| `kit.workflows.close` | Close | `WorkflowEditor` |
| `kit.workflows.move_up` | Up | `WorkflowEditor` |
| `kit.workflows.move_up_label` | Move {name} up | `WorkflowEditor` |
| `kit.workflows.move_down` | Down | `WorkflowEditor` |
| `kit.workflows.move_down_label` | Move {name} down | `WorkflowEditor` |
| `kit.workflows.moved_to` | Now {place} of {count}. | `WorkflowEditor` |
| `kit.workflows.add` | Add | `WorkflowEditor` |
| `kit.workflows.added` | {name} added. | `WorkflowEditor` |
| `kit.workflows.remove` | Remove | `WorkflowEditor` |
| `kit.workflows.remove_label` | Remove {name} | `WorkflowEditor` |
| `kit.workflows.removed` | {name} removed. | `WorkflowEditor` |
| `kit.workflows.at_most` | There are {count}, and no more fit. | `WorkflowEditor` |
| `kit.workflows.bar` | Save and publish | `WorkflowEditor` |
| `kit.workflows.save` | Save draft | `WorkflowEditor` |
| `kit.workflows.saving` | Saving... | `WorkflowEditor` |
| `kit.workflows.saved` | Draft saved. It has no problems. | `WorkflowEditor` |
| `kit.workflows.saved_with_problems` | Draft saved, with {problems}. | `WorkflowEditor` |
| `kit.workflows.publish` | Publish | `WorkflowEditor` |
| `kit.workflows.publish_title` | Publish this workflow? | `WorkflowEditor` |
| `kit.workflows.publish_text` | It takes effect at once, also for the items that already exist. | `WorkflowEditor` |
| `kit.workflows.publish_problems` | Settle the problems first, then publish. | `WorkflowEditor` |
| `kit.workflows.publish_unknown` | It is not known whether your publication arrived. The version shown here is the one in force now. | `WorkflowEditor` |
| `kit.workflows.published` | Version {number} is published. | `WorkflowEditor` |
| `kit.workflows.discard` | Discard | `WorkflowEditor` |
| `kit.workflows.discard_title` | Discard the draft? | `WorkflowEditor` |
| `kit.workflows.discard_changes_title` | Discard your changes? | `WorkflowEditor` |
| `kit.workflows.discard_text` | The draft and the changes on this page are lost. The version in force stays. | `WorkflowEditor` |
| `kit.workflows.discard_text_changes` | The changes on this page are lost. The version in force stays. | `WorkflowEditor` |
| `kit.workflows.discard_text_workflow` | This workflow was never published, so it goes away with its draft, and the variant uses the shared one. | `WorkflowEditor` |
| `kit.workflows.discarded` | Discarded. | `WorkflowEditor` |
| `kit.workflows.discarded_workflow` | The workflow is gone. | `WorkflowEditor` |
| `kit.workflows.versions` | Earlier versions | `WorkflowEditor` |
| `kit.workflows.versions_text` | Look at a version, or use it as the starting point of a new draft. | `WorkflowEditor` |
| `kit.workflows.column_version` | Version | `WorkflowEditor` |
| `kit.workflows.column_published` | Published | `WorkflowEditor` |
| `kit.workflows.column_actions` | Actions | `WorkflowEditor` |
| `kit.workflows.in_force` | In force | `WorkflowEditor` |
| `kit.workflows.version_look` | Look | `WorkflowEditor` |
| `kit.workflows.version_look_label` | Look at version {number} | `WorkflowEditor` |
| `kit.workflows.version_title` | Version {number} | `WorkflowEditor` |
| `kit.workflows.version_take` | Use as a draft | `WorkflowEditor` |
| `kit.workflows.version_take_text` | It goes on the screen as unsaved changes. Nothing changes until you save and publish. | `WorkflowEditor` |
| `kit.workflows.version_taken` | Version {number} is on the screen, not saved yet. | `WorkflowEditor` |
| `kit.workflows.version_taken_retired` | Version {number} is on the screen, not saved yet. States published since came along as retired: {count}. | `WorkflowEditor` |
| `kit.workflows.leave` | Leave without saving | `WorkflowEditor` |
| `kit.workflows.leave_title` | Leave your changes? | `WorkflowEditor` |
| `kit.workflows.leave_text` | The changes on this page are not saved, and are lost if you open another workflow. | `WorkflowEditor` |
| `kit.workflows.problem_malformed` | The workflow cannot be read. | `WorkflowEditor` |
| `kit.workflows.problem_too_large` | The workflow is too large. Shorten or remove something. | `WorkflowEditor` |
| `kit.workflows.problem_missing` | Fill this in. | `WorkflowEditor`, `WorkflowActions` |
| `kit.workflows.problem_invalid_key` | Use letters, digits, hyphens and underscores, 64 at most. | `WorkflowEditor` |
| `kit.workflows.problem_duplicate` | This is already in use. | `WorkflowEditor` |
| `kit.workflows.problem_invalid_entry` | The application cannot read this. | `WorkflowEditor` |
| `kit.workflows.problem_too_many` | There are too many. At most: {max}. | `WorkflowEditor` |
| `kit.workflows.problem_too_deep` | The groups are nested too deep. Levels at most: {max}. | `WorkflowEditor` |
| `kit.workflows.problem_too_long` | This text is too long. Characters at most: {max}. | `WorkflowEditor`, `WorkflowActions` |
| `kit.workflows.problem_invalid_text` | This text has characters that are not allowed. | `WorkflowEditor` |
| `kit.workflows.problem_invalid_placeholder` | A value in braces does not exist, or a brace is not closed. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_language` | This language is not in the list, or is not offered. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_category` | Choose a category. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_mark` | The application no longer has this mark. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_state` | This state does not exist. | `WorkflowEditor` |
| `kit.workflows.problem_same_state` | A transition cannot lead to the state it leaves. | `WorkflowEditor` |
| `kit.workflows.problem_retired_state` | This state is retired: nothing can enter it. | `WorkflowEditor` |
| `kit.workflows.problem_removed_state` | A published state is missing. Bring it back as retired. | `WorkflowEditor` |
| `kit.workflows.problem_nobody_can` | Nobody can make this transition. Add who may, or what the application does it for. | `WorkflowEditor` |
| `kit.workflows.problem_audit_required` | The application cannot keep the reasons in an audit trail. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_permission` | The application no longer has this permission. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_role` | This role does not exist any more. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_trigger` | The application no longer has this event. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_field` | This field does not exist any more. | `WorkflowEditor` |
| `kit.workflows.problem_wrong_field` | This field does not fit here. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_operator` | This comparison does not fit the field. | `WorkflowEditor` |
| `kit.workflows.problem_invalid_value` | This value does not fit the field. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_option` | This option does not exist any more. | `WorkflowEditor` |
| `kit.workflows.problem_not_offered` | The application does not offer this here. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_action` | The application no longer has this action. | `WorkflowEditor` |
| `kit.workflows.problem_unknown_parameter` | The action has no such setting. | `WorkflowEditor` |
| `kit.workflows.problem_other` | The application does not accept this. | `WorkflowEditor` |
| `kit.workflows.actions_label` | State and next steps | `WorkflowActions` |
| `kit.workflows.state_label` | State | `WorkflowActions` |
| `kit.workflows.not_ready` | Something is still missing. | `WorkflowActions` |
| `kit.workflows.override_offer` | You can still do it if you write a reason. | `WorkflowActions` |
| `kit.workflows.override_title` | {name}: write a reason | `WorkflowActions` |
| `kit.workflows.override_reason` | Reason | `WorkflowActions` |
| `kit.workflows.override_reason_hint` | It is kept in the audit trail with this move. Characters at most: {max}. | `WorkflowActions` |
| `kit.workflows.moved` | Moved to {name}. | `WorkflowActions` |
| `kit.workflows.moved_unread` | Moved to {name}. This page still shows the state before. | `WorkflowActions` |
| `kit.workflows.moved_first` | Somebody else moved this first. It is now in {name}. | `WorkflowActions` |
| `kit.workflows.error_changed` | Somebody else moved this first. Read it again. | every `ui.errorMessage` |
| `kit.workflows.error_not_allowed` | You may not make this move. | every `ui.errorMessage` |
| `kit.workflows.error_condition` | The conditions for this move are not met. | every `ui.errorMessage` |
| `kit.workflows.error_reason_too_long` | The reason is too long. Shorten it. | every `ui.errorMessage` |
| `kit.workflows.error_broken` | This workflow needs an administrator before anything can move. | every `ui.errorMessage` |
| `kit.workflows.error_not_configured` | There is no published workflow for this yet. | every `ui.errorMessage` |
| `kit.workflows.error_draft_changed` | This workflow changed after you opened it. Read it again. | every `ui.errorMessage` |
| `kit.workflows.error_invalid` | The workflow has problems that must be settled first. | every `ui.errorMessage` |
| `kit.workflows.error_invalid_request` | The request was not understood. | every `ui.errorMessage` |
| `kit.workflows.error_limit` | There are too many workflows already. | every `ui.errorMessage` |
| `kit.workflows.error_not_found` | This workflow does not exist, or you cannot see it. | every `ui.errorMessage` |
