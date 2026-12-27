import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import WorkflowHost from '../test/WorkflowHost.svelte';
import type { WorkflowEditorProps } from './props.js';
import type { WorkflowClient, WorkflowDefinition } from './workflows.js';

const refused = (code: string, more: object = {}) => Object.assign(new Error(code), { code, status: 409, ...more });
const limits = { bytes: 262144, states: 64, transitions: 256, who: 20, conditions: 20, levels: 3, effects: 10, recipients: 20, languages: 16, options: 256, keyLength: 64, titleLength: 160, textLength: 1000 };
const kind = { key: 'ticket', languages: ['en'], variants: [], fields: [], permissions: [], roles: [], marks: [], triggers: [], actions: [], webhooks: [], notifications: false, mail: false, startEffects: false, maximumWorkflows: 64 };
const drawn = (name = 'New') => ({ languages: ['en'], start: { to: 'new' }, states: [{ key: 'new', label: { en: name }, category: 'to-do' }], transitions: [], later: 1 });
const at = '2026-12-20T09:30:00Z';

interface Sent {
  path: string;
  body: any;
  confirmable: boolean;
}

// A host with one published workflow and a draft at revision 4. `write` may refuse a write, or change what is stored.
function mount(write: (call: Sent, stored: { revision: number; number: number; draft?: WorkflowDefinition; problems: unknown[] }) => unknown = () => undefined, props: Partial<WorkflowEditorProps> = {}, config = {}, fields: object[] = [], first: WorkflowDefinition = drawn()) {
  const sent: Sent[] = [];
  const stored = { revision: 4, draft: first as WorkflowDefinition | undefined, problems: [] as unknown[], number: 2 };
  const summary = () => ({ id: 'w1', kind: 'ticket', variant: null, version: { number: stored.number, at }, hasDraft: stored.draft !== undefined, revision: stored.revision });
  const detail = () => ({ workflow: summary(), current: { definition: drawn(), problems: [] }, draft: stored.draft ? { definition: stored.draft, problems: stored.problems } : null });
  const client = {
    get: vi.fn(async (path: string) => {
      const name = path.split('?')[0]!;
      return structuredClone(name.endsWith('/kinds') ? { kinds: [{ ...kind, fields }], limits } : name.endsWith('/workflows') ? { workflows: [summary()] } : detail());
    }),
    state: async () => ({ status: 'authenticated', csrf: 'c', identity: { userId: 'u1', features: { actionConfirmation: true } } }),
    operation: async (path: string, body: any, options: { method?: string; confirmable?: boolean } = {}) => {
      const call = { path, body: structuredClone(body), confirmable: options.confirmable === true };
      sent.push(call);
      const answer = write(call, stored);
      if (answer instanceof Error) throw answer;
      if (answer !== undefined) return answer;
      if (path.includes('/draft')) {
        stored.draft = call.body.definition;
        stored.revision += 1;
        return detail();
      }
      stored.draft = undefined;
      stored.revision += 1;
      stored.number += 1;
      return { number: stored.number, at };
    },
  };
  const onChange = vi.fn();
  const result = render(WorkflowHost, { props: { config, editor: { client: client as unknown as WorkflowClient, onChange, formatInstant: () => 'then', ...props } } });
  return { ...result, client, sent, stored, onChange, user: userEvent.setup() };
}
const unknown = 'It is not known whether your publication arrived. The version shown here is the one in force now.';
const press = (user: ReturnType<typeof userEvent.setup>, name: string) => screen.findByRole('button', { name }).then((button) => user.click(button));
const edit = (name: string) => screen.queryByRole('button', { name: `Edit \u2068${name}\u2069` });
const addState = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.type(await screen.findByLabelText('Name of the new state'), name);
  await press(user, 'Add state');
};

describe('WorkflowEditor', () => {
  it('saves what is on the screen before it publishes, and publishes that revision', async () => {
    const { user, sent, onChange } = mount();
    await addState(user, 'Closed');
    await press(user, 'Publish');
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish this workflow?' });
    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    await screen.findByText('Version 3 is published.');
    expect(sent.map((call) => [call.path, call.body.revision])).toEqual([['/workflows/w1/draft', 4], ['/workflows/w1/publish', 5]]);
    expect(sent[0]!.body.definition).toMatchObject({ later: 1, states: [{ key: 'new' }, { key: 'closed' }] });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('does not ask to publish a draft that came back with problems', async () => {
    const { user, sent, stored } = mount();
    stored.problems = [{ code: 'Workflows.Problem.TooLong', path: '$.states[1].label.en', max: 160 }];
    await addState(user, 'Closed');
    await press(user, 'Publish');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: '1 problem' })));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('publishes nothing when the save before it was refused', async () => {
    const { user, sent } = mount(() => refused('Workflows.DraftChanged'));
    await addState(user, 'Closed');
    await press(user, 'Publish');
    await screen.findByText(/This workflow changed after you opened it/);
    expect(edit('Closed')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(sent.map((call) => call.path)).toEqual(['/workflows/w1/draft']);
  });

  it('keeps what was typed while a save was on its way, as unsaved', async () => {
    const { user, sent, client } = mount();
    let release = () => {};
    const operation = client.operation;
    client.operation = async (...call) => {
      const answer = await operation(...call);
      await new Promise<void>((resolve) => (release = resolve));
      return answer;
    };
    await addState(user, 'One');
    await press(user, 'Save draft');
    await addState(user, 'Two');
    release();
    await screen.findByText('Draft saved. It has no problems.');
    expect(edit('Two')).toBeTruthy();
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    await press(user, 'Save draft');
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.body.revision).toBe(5);
    release();
  });

  it('shows the problems the host found only at the publication', async () => {
    const { user } = mount((call, stored) => {
      if (!call.path.includes('/publish')) return undefined;
      stored.problems = [{ code: 'Workflows.Problem.UnknownPermission', path: '$', max: null }];
      return refused('Workflows.Invalid', { status: 422 });
    });
    await press(user, 'Publish');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    await within(dialog).findByText('The workflow has problems that must be settled first.');
    await screen.findByText('The application no longer has this permission.');
  });

  it('steps up for the publication and sends it once more', async () => {
    let tries = 0;
    const stepUp = vi.fn(async () => true);
    const { user, sent } = mount((call) => (call.path.includes('/publish') && (tries += 1) === 1 ? refused('Bff.StepUpRequired') : undefined), {}, { stepUp });
    await press(user, 'Publish');
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Publish' }));
    await screen.findByText('Version 3 is published.');
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(sent.map((call) => call.body.revision)).toEqual([4, 4]);
  });

  it('publishes through the confirmation of the host, and reads again when the outcome is unknown', async () => {
    let verified = false;
    const challenge = { originalRequestId: 'r'.repeat(24), action: 'workflows.publish', reason: 'required', resource: { kind: 'workflow', displayName: 'Tickets' }, count: 1, phrase: null, assurance: null, methods: [], attemptsLeft: 5, expiresAt: '2030-01-01T00:00:00Z' };
    const { user, sent, client } = mount((call) => {
      if (call.path === '/action-confirmations/verify') {
        verified = true;
        return { state: null };
      }
      return verified ? refused('Bff.OutcomeUnknown') : refused('Bff.ActionConfirmationRequired', { status: 403, source: 'bff', challenge });
    }, { confirm: true });
    await press(user, 'Publish');
    const dialog = await screen.findByRole('alertdialog');
    await within(dialog).findByText('Affects: \u2068Tickets\u2069');
    const reads = client.get.mock.calls.length;
    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    await screen.findByText(unknown);
    expect(client.get.mock.calls.length).toBe(reads + 1);
    expect(sent.filter((call) => call.path.includes('/publish')).map((call) => call.confirmable)).toEqual([true, true]);
  });

  it('says which drawing is on the screen when an earlier version is taken over unsaved changes', async () => {
    const { user, client } = mount();
    const get = client.get.getMockImplementation()!;
    client.get.mockImplementation(async (path: string) => (path.endsWith('/versions') ? { versions: [{ number: 1, at }] } : path.endsWith('/versions/1') ? { number: 1, definition: drawn('Old') } : get(path)) as never);
    await addState(user, 'Mine');
    await press(user, 'Earlier versions');
    await press(user, 'Look at version 1');
    await press(user, 'Use as a draft');
    await screen.findByText('On the screen: version 1, not saved. The other drawings are kept until you save one or leave.');
    expect([edit('Old') !== null, edit('Mine')]).toEqual([true, null]);
    await press(user, 'Show: my changes');
    await screen.findByText('On the screen: my changes. The other drawings are kept until you save one or leave.');
    expect([edit('Old'), edit('Mine') !== null]).toEqual([null, true]);
    await press(user, 'Show: version 1, not saved');
    expect(edit('Old')).toBeTruthy();
    expect(document.body.textContent).not.toContain('the latest saved');
  });

  it('keeps the changes of the person through a second conflict', async () => {
    const { user, stored } = mount((call, now) => (call.body.revision === now.revision ? undefined : refused('Workflows.DraftChanged')));
    const theirs = (name: string) => Object.assign(stored, { draft: drawn(name), revision: stored.revision + 1 });
    await addState(user, 'First');
    theirs('Theirs');
    await press(user, 'Save draft');
    await press(user, 'Read again');
    await waitFor(() => expect(edit('Theirs')).toBeTruthy());
    // Nothing changed on the latest: another reading keeps the first drawing and adds none.
    theirs('Later');
    await press(user, 'Publish');
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Publish' }));
    await press(user, 'Cancel');
    await press(user, 'Read again');
    await waitFor(() => expect(edit('Later')).toBeTruthy());
    expect(screen.getAllByRole('button', { name: /^Show: / }).map((button) => button.textContent)).toEqual(['Show: my changes']);
    await addState(user, 'Second');
    theirs('Last');
    await press(user, 'Save draft');
    await press(user, 'Read again');
    await waitFor(() => expect(edit('Last')).toBeTruthy());
    await press(user, 'Show: my changes (2)');
    expect(edit('First')).toBeTruthy();
    await press(user, 'Show: my changes');
    expect(edit('Second')).toBeTruthy();
  });

  it('drops what belongs to the scope before', async () => {
    const { user, client, rerender, sent } = mount();
    await addState(user, 'Closed');
    await rerender({ editor: { client: client as unknown as WorkflowClient, scope: 'company:2' } });
    await waitFor(() => expect(client.get).toHaveBeenLastCalledWith('/api/workflows/w1?scope=company%3A2'));
    await waitFor(() => expect(edit('New')).toBeTruthy());
    expect(edit('Closed')).toBeNull();
    expect(sent).toEqual([]);
  });

  it('asks before the page goes away with unsaved changes, and only then', async () => {
    const { user } = mount();
    await screen.findByText('Draft');
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    await addState(user, 'Closed');
    expect(leave()).toBe(true);
  });

  it('says why the workflows could not be read, and reads them again', async () => {
    const { user, client } = mount();
    await screen.findByText('Draft');
    client.get.mockRejectedValueOnce(refused('Workflows.NotFound'));
    await render(WorkflowHost, { props: { editor: { client: client as unknown as WorkflowClient } } });
    await screen.findByText('This workflow does not exist, or you cannot see it.');
    await press(user, 'Try again');
    await waitFor(() => expect(screen.queryByText('This workflow does not exist, or you cannot see it.')).toBeNull());
  });
});

// A host with the workflow of every variant and the one of the variant "bug", which was never published.
function variants(created = true) {
  const shared = { id: 's1', kind: 'ticket', variant: null, version: { number: 1, at }, hasDraft: false, revision: 2 };
  const base = { definition: drawn('New') as ReturnType<typeof drawn>, problems: [] as unknown[] };
  const host = { base, own: created ? { id: 'b1', revision: 1, draft: drawn('New') as WorkflowDefinition, problems: [] as unknown[] } : undefined, made: 0, refuse: undefined as Error | undefined, sent: [] as string[], onDirty: vi.fn() };
  const mine = () => ({ id: host.own!.id, kind: 'ticket', variant: 'bug', version: null, hasDraft: true, revision: host.own!.revision });
  const detail = () => ({ workflow: mine(), current: null, draft: { definition: host.own!.draft, problems: host.own!.problems } });
  const client = {
    get: async (path: string) => {
      const name = path.split('?')[0]!;
      if (name.endsWith('/kinds')) return structuredClone({ kinds: [{ ...kind, variants: [{ key: 'bug', label: { en: 'Bug' } }] }], limits });
      if (name.endsWith('/workflows')) return structuredClone({ workflows: [shared, ...(host.own ? [mine()] : [])] });
      if (name.endsWith('/s1')) return structuredClone({ workflow: shared, current: host.base, draft: null });
      if (host.own && name.endsWith(`/${host.own.id}`)) return structuredClone(detail());
      throw refused('Workflows.NotFound', { status: 404 });
    },
    operation: async (path: string, body: any) => {
      host.sent.push(path);
      if (host.refuse) {
        const error = host.refuse;
        host.refuse = undefined;
        throw error;
      }
      if (path.endsWith('/workflows')) {
        host.own = { id: `b${(host.made += 1) + 1}`, revision: 1, draft: structuredClone(host.base.definition), problems: [] };
        return structuredClone(detail());
      }
      if (!host.own || !path.includes(`/${host.own.id}/`)) throw refused('Workflows.NotFound', { status: 404 });
      if (body && body.revision !== host.own.revision) throw refused('Workflows.DraftChanged');
      host.own.draft = structuredClone(body.definition);
      host.own.revision += 1;
      return structuredClone(detail());
    },
  };
  render(WorkflowHost, { props: { editor: { client: client as unknown as WorkflowClient, kind: 'ticket', variant: 'bug', onDirty: host.onDirty } } });
  return { host, user: userEvent.setup() };
}

describe('WorkflowEditor: a variant without a version', () => {
  const removed = [{ code: 'Workflows.Problem.RemovedState', path: '$.states', max: null }];

  it('names and brings back a state published in the shared workflow since, after a save and after reading again', async () => {
    const { host, user } = variants();
    await addState(user, 'Mine');
    host.base.definition = { ...drawn('New'), states: [...drawn('New').states, { key: 'late', label: { en: 'Late' }, category: 'done' }] };
    host.own!.problems = removed;
    await press(user, 'Save draft');
    await screen.findByText(/^These published states are missing: Late\./);
    await press(user, 'Bring them back as retired');
    expect(edit('Late')).toBeTruthy();
    host.base.definition = { ...host.base.definition, states: [...host.base.definition.states, { key: 'later', label: { en: 'Later' }, category: 'done' }] };
    host.own!.revision += 1;
    await press(user, 'Save draft');
    await press(user, 'Read again');
    await screen.findByText(/^These published states are missing: Late, Later\./);
  });

  it('offers a creation that failed again', async () => {
    const { host, user } = variants(false);
    host.refuse = refused('Bff.NetworkFailure', { status: 0 });
    await press(user, 'Give it its own workflow');
    await press(user, 'Try again');
    await screen.findByText('Never published');
    expect(host.sent).toHaveLength(2);
  });

  it('keeps the drawing of a workflow somebody else removed, and puts it into a new one', async () => {
    const { host, user } = variants();
    await addState(user, 'Mine');
    host.own = undefined;
    await press(user, 'Save draft');
    await screen.findByText(/^This workflow was removed after you opened it\./);
    expect(host.onDirty.mock.calls).toEqual([[true]]);
    await press(user, 'Give it its own workflow');
    await press(user, 'Show: my changes');
    expect(edit('Mine')).toBeTruthy();
    await press(user, 'Save draft');
    await screen.findByText('Draft saved. It has no problems.');
    expect(host.sent.at(-1)).toBe('/workflows/b2/draft');
    expect((host.own as unknown as { draft: { states: unknown[] } }).draft.states).toHaveLength(2);
    expect(host.onDirty.mock.calls).toEqual([[true], [false]]);
  });

  it('opens the workflow that took the place of a removed one', async () => {
    const { host, user } = variants();
    await addState(user, 'Mine');
    host.own = { id: 'b9', revision: 1, draft: drawn('Theirs'), problems: [] };
    await press(user, 'Save draft');
    await waitFor(() => expect(edit('Theirs')).toBeTruthy());
    await press(user, 'Show: my changes');
    expect(edit('Mine')).toBeTruthy();
  });
});

describe('WorkflowEditor: what the person is told and asked', () => {
  it('reads again after a lost answer to its own publication, also without a confirmation', async () => {
    const { user } = mount((call, stored) => {
      if (!call.path.includes('/publish')) return undefined;
      stored.draft = undefined;
      stored.number += 1;
      stored.revision += 1;
      return refused('Bff.NetworkFailure', { status: 0, outcomeUnknown: true });
    });
    await press(user, 'Publish');
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Publish' }));
    await screen.findByText(unknown);
    await screen.findByText('Version 3 in force since then');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByText(/changed after you opened it/)).toBeNull();
  });

  it('does not speak of changes to a person who made none', async () => {
    const { user } = mount(() => refused('Workflows.DraftChanged'));
    await press(user, 'Publish');
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Publish' }));
    await screen.findByText(/^This workflow changed after you opened it, so nothing was saved or published\./);
    expect(document.body.textContent).not.toMatch(/Your changes are still here|Somebody else/);
  });

  it('saves and publishes nothing while a key is refused, and does not lose it', async () => {
    const { user, sent } = mount();
    await addState(user, 'Closed');
    const key = () => screen.getByLabelText('Key') as HTMLInputElement;
    await user.clear(key());
    await user.type(key(), 'not a key');
    for (const name of ['Save draft', 'Publish', 'Edit \u2068Closed\u2069', 'Add state', 'Edit \u2068New\u2069']) {
      await press(user, name);
      await screen.findByText('Correct the key first, or put the old one back.');
      await waitFor(() => expect(document.activeElement).toBe(key()));
      expect(key().value).toBe('not a key');
    }
    expect(sent).toEqual([]);
    expect(screen.getAllByRole('button', { name: /^Edit / })).toHaveLength(2);
    await user.clear(key());
    await user.type(key(), 'shut');
    await press(user, 'Save draft');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.definition.states[1].key).toBe('shut');
  });

  it('does not publish the old key of a saved draft while the new one is refused', async () => {
    const { user, sent } = mount(undefined, {}, {}, [], { ...drawn(), states: [...drawn().states, { key: 'done', label: { en: 'Done' }, category: 'done' }] });
    await press(user, 'Edit \u2068Done\u2069');
    await user.type(screen.getByLabelText('Key'), '!');
    await press(user, 'Publish');
    await screen.findByText('Correct the key first, or put the old one back.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(sent).toEqual([]);
    await user.type(screen.getByLabelText('Key'), '{Backspace}');
    await press(user, 'Publish');
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  it('tells the product when leaving would lose something, and when it no longer would', async () => {
    const onDirty = vi.fn();
    const { user, unmount } = mount(undefined, { onDirty });
    await screen.findByText('Draft');
    expect(onDirty).not.toHaveBeenCalled();
    await addState(user, 'One');
    expect(onDirty.mock.calls).toEqual([[true]]);
    await press(user, 'Save draft');
    await waitFor(() => expect(onDirty.mock.calls).toEqual([[true], [false]]));
    await addState(user, 'Two');
    unmount();
    expect(onDirty.mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it('keeps a duration as it is typed, digit by digit', async () => {
    const instant = { key: 'answered', label: { en: 'Answered' }, type: 'instant', options: [], operators: ['older-than'], texts: true };
    const transition = { key: 'go', from: '*', to: 'new', label: { en: 'Go' }, when: { all: [{ field: 'answered', is: 'older-than', value: 'PT3H' }] } };
    const { user, sent } = mount(undefined, {}, {}, [instant], { ...drawn(), transitions: [transition] });
    await press(user, 'Edit \u2068Go\u2069');
    const amount = (await screen.findByLabelText('Amount')) as HTMLInputElement;
    const unit = screen.getByLabelText('Unit') as HTMLSelectElement;
    await user.clear(amount);
    expect(unit.value).toBe('H');
    for (const [digit, text] of [['2', '2'], ['4', '24'], ['5', '245']] as const) {
      await user.type(amount, digit);
      expect([amount.value, unit.value]).toEqual([text, 'H']);
    }
    await press(user, 'Save draft');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.definition.transitions[0].when.all[0].value).toBe('PT245H');
  });

  it('marks no arrow of the diagram for an open state whose key is empty', async () => {
    const first = drawn();
    const states = [...first.states, { key: '', label: { en: 'Blank' }, category: 'to-do' }];
    const { user } = mount(undefined, {}, {}, [], { ...first, states, transitions: [{ key: 'go', from: '*', to: 'new', label: { en: 'Go' } }] });
    const marked = () => document.querySelectorAll('.kit-flow-diagram__edge--active').length;
    await press(user, 'Edit \u2068New\u2069');
    await waitFor(() => expect(marked()).toBe(1));
    await press(user, 'Edit \u2068Blank\u2069');
    await screen.findByRole('textbox', { name: 'Key' });
    expect(marked()).toBe(0);
  });

  it('discards nothing after the step-up once another scope is on the page', async () => {
    let answer!: (verified: boolean) => void;
    const config = { stepUp: vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve))) };
    const { user, sent, client, onChange, rerender } = mount(() => refused('Bff.StepUpRequired'), { scope: 'one' }, config);
    await press(user, 'Discard');
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(config.stepUp).toHaveBeenCalled());
    client.get.mockClear();
    await rerender({ config, editor: { client: client as unknown as WorkflowClient, onChange, scope: 'two' } });
    await waitFor(() => expect(client.get).toHaveBeenCalledTimes(3));
    await screen.findByRole('button', { name: 'Discard' });
    answer(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toHaveLength(1);
  });
});

describe('WorkflowActions', () => {
  const state = (key: string, label: string, category = 1) => ({ key, label, category, marks: [], retired: false });
  const view = { state: state('working', 'Working'), transitions: [{ key: 'close', label: 'Close', to: state('closed', 'Closed', 2), allowed: true, message: null }] };
  const after = { state: state('closed', 'Closed', 2), transitions: [] };

  it('steps up for a move and sends it once more, then reads the view when the move answers nothing', async () => {
    const stepUp = vi.fn(async () => true);
    const onMove = vi.fn().mockRejectedValueOnce(refused('Bff.StepUpRequired')).mockResolvedValueOnce(undefined);
    const onReload = vi.fn(async () => after);
    render(WorkflowHost, { props: { config: { stepUp }, actions: { view, onMove, onReload } } });
    await press(userEvent.setup(), 'Close');
    await screen.findByText('Moved to Closed.');
    expect([stepUp.mock.calls.length, onMove.mock.calls.length, onReload.mock.calls.length]).toEqual([1, 2, 1]);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('moves nothing when the person does not verify', async () => {
    const onMove = vi.fn().mockRejectedValue(refused('Bff.StepUpRequired'));
    const onReload = vi.fn(async () => after);
    render(WorkflowHost, { props: { config: { stepUp: async () => false }, actions: { view, onMove, onReload } } });
    await press(userEvent.setup(), 'Close');
    await waitFor(() => expect(screen.getByRole('alert').textContent).not.toBe(''));
    expect(screen.queryByText(/Moved to/)).toBeNull();
    expect([onMove.mock.calls.length, onReload.mock.calls.length]).toEqual([1, 0]);
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ key: 'close' }), expect.objectContaining({ key: 'working' }));
  });

  it('offers to read again when the view could not be read after somebody else moved it', async () => {
    const onReload = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(after);
    render(WorkflowHost, { props: { actions: { view, onMove: async () => { throw refused('Workflows.OtherState'); }, onReload } } });
    const user = userEvent.setup();
    await press(user, 'Close');
    await screen.findByText('Somebody else moved this first. Read it again.');
    await press(user, 'Read again');
    await waitFor(() => expect(screen.getByText('Closed')).toBeTruthy());
    expect(screen.queryByText(/Somebody else/)).toBeNull();
  });

  it.each([
    ['nothing', undefined],
    ['something that is no view', { ok: true }],
  ])('says that a move was made when it answered %s and the view could not be read', async (_, answer) => {
    const onMove = vi.fn(async () => answer);
    const onReload = vi.fn().mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(after);
    render(WorkflowHost, { props: { actions: { view, onMove, onReload } } });
    const user = userEvent.setup();
    await press(user, 'Close');
    await screen.findByText('Moved to Closed. This page still shows the state before.');
    expect(screen.getByRole('alert').textContent).toBe('');
    // The buttons are those of the state before: another press must not move it again.
    await press(user, 'Close');
    expect(onMove).toHaveBeenCalledTimes(1);
    await press(user, 'Read again');
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Moved to Closed. This page still shows the state before.')).toBeTruthy();
    await press(user, 'Read again');
    await waitFor(() => expect(screen.getByText('Closed')).toBeTruthy());
    expect(screen.queryByText(/still shows/)).toBeNull();
  });

  it('says nothing of an earlier move beside another entity', async () => {
    const { rerender } = render(WorkflowHost, { props: { actions: { view, onMove: async () => after } } });
    await press(userEvent.setup(), 'Close');
    await screen.findByText('Moved to Closed.');
    await rerender({ actions: { view: { state: state('waiting', 'Waiting'), transitions: [] }, onMove: async () => after } });
    expect(screen.getByText('Waiting')).toBeTruthy();
    expect(screen.queryByText('Moved to Closed.')).toBeNull();
  });

  it.each(['answer', 'refusal'])('drops the late %s of a move once another entity is on the page', async (kind) => {
    let settle = () => {};
    const onMove = () => new Promise((resolve, reject) => (settle = () => (kind === 'answer' ? resolve(after) : reject(refused('Workflows.Changed')))));
    const onReload = vi.fn(async () => after);
    const { rerender } = render(WorkflowHost, { props: { actions: { view, onMove, onReload } } });
    await press(userEvent.setup(), 'Close');
    const other = { state: state('waiting', 'Waiting'), transitions: [{ key: 'ask', label: 'Ask', to: state('working', 'Working'), allowed: true, message: null }] };
    await rerender({ actions: { view: other, onMove, onReload } });
    expect(screen.getByRole('button', { name: 'Ask' }).getAttribute('aria-disabled')).toBeNull();
    settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('Waiting')).toBeTruthy();
    expect(screen.queryByText(/Moved to|moved this first/)).toBeNull();
    expect(onReload).not.toHaveBeenCalled();
  });

  // A step-up that waits until the test answers, while the page gets other props.
  async function whileVerifying(first: object, next: object | undefined) {
    let answer!: (verified: boolean) => void;
    const stepUp = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const onMove = vi.fn().mockRejectedValueOnce(refused('Bff.StepUpRequired')).mockResolvedValue(after);
    const shown = render(WorkflowHost, { props: { config: { stepUp }, actions: { view, onMove, ...first } } });
    await press(userEvent.setup(), 'Close');
    await waitFor(() => expect(stepUp).toHaveBeenCalled());
    if (next) await shown.rerender({ config: { stepUp }, actions: { view, onMove, ...first, ...next } });
    else shown.unmount();
    answer(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return onMove.mock.calls.length;
  }
  const askAgain = 'This changed while you were confirming. Check it and confirm again.';

  it.each([
    ['another view came', {}, { view: structuredClone(view) }],
    ['another entity came with the same view', { item: 'A' }, { item: 'B' }],
    ['the same entity is in another state', { item: 'A' }, { view: { ...view, state: state('waiting', 'Waiting') } }],
  ])('does not send a move after the step-up when %s, and says so', async (_, first, next) => {
    expect(await whileVerifying(first, next)).toBe(1);
    expect(screen.getByRole('alert').textContent).toBe(askAgain);
    expect(screen.getByRole('button', { name: 'Close' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('does not send a move after the step-up when its buttons left the page', async () => {
    expect(await whileVerifying({ item: 'A' }, undefined)).toBe(1);
  });

  it('sends the move after the step-up when the page only read the same entity again', async () => {
    expect(await whileVerifying({ item: 'A' }, { view: structuredClone(view) })).toBe(2);
    expect(screen.queryByText(askAgain)).toBeNull();
    expect(screen.getByText('Moved to Closed.')).toBeTruthy();
  });

  it('sends one move when the page reads the same entity again while it is on its way', async () => {
    let done = (_: unknown) => {};
    const onMove = vi.fn(() => new Promise((resolve) => (done = resolve)));
    const { rerender } = render(WorkflowHost, { props: { actions: { view, onMove, item: 'A' } } });
    const user = userEvent.setup();
    await press(user, 'Close');
    await rerender({ actions: { view: structuredClone(view), onMove, item: 'A' } });
    await press(user, 'Close');
    expect(onMove).toHaveBeenCalledTimes(1);
    done(after);
    await screen.findByText('Moved to Closed.');
  });

  it('sends one move for two presses', async () => {
    let done = (_: unknown) => {};
    const onMove = vi.fn(() => new Promise((resolve) => (done = resolve)));
    render(WorkflowHost, { props: { actions: { view, onMove } } });
    const user = userEvent.setup();
    await press(user, 'Close');
    await press(user, 'Close');
    done(after);
    await screen.findByText('Moved to Closed.');
    expect(onMove).toHaveBeenCalledTimes(1);
  });
});
