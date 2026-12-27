import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import WorkflowHost from '../test/WorkflowHost.svelte';
import type { WorkflowEditorProps } from './props.js';
import type { WorkflowClient, WorkflowDefinition } from './workflows.js';

const refused = (code: string, more: object = {}) => Object.assign(new Error(code), { code, status: 409, ...more });
const limits = { workflows: 64, bytes: 262144, states: 64, transitions: 256, who: 20, conditions: 20, levels: 3, effects: 10, recipients: 20, languages: 16, options: 100, keyLength: 64, titleLength: 160, textLength: 1000 };
const kind = { key: 'ticket', languages: ['en'], variants: [], fields: [], permissions: [], roles: [], marks: [], triggers: [], actions: [], webhooks: [], notifications: false, mail: false, startEffects: false, maximumWorkflows: 64 };
const drawn = (name = 'New') => ({ languages: ['en'], start: { to: 'new' }, states: [{ key: 'new', label: { en: name }, category: 'to-do' }], transitions: [], later: 1 });
const at = '2026-12-20T09:30:00Z';

interface Sent {
  path: string;
  body: any;
  confirmable: boolean;
}

// A host with one published workflow and a draft at revision 4. `write` may refuse a write, or change what is stored.
function mount(write: (call: Sent, stored: { revision: number; draft?: WorkflowDefinition; problems: unknown[] }) => unknown = () => undefined, props: Partial<WorkflowEditorProps> = {}, config = {}) {
  const sent: Sent[] = [];
  const stored = { revision: 4, draft: drawn() as WorkflowDefinition | undefined, problems: [] as unknown[], number: 2 };
  const summary = () => ({ id: 'w1', kind: 'ticket', variant: null, version: { number: stored.number, by: null, at }, hasDraft: stored.draft !== undefined, revision: stored.revision });
  const detail = () => ({ workflow: summary(), current: { definition: drawn(), problems: [] }, draft: stored.draft ? { definition: stored.draft, problems: stored.problems } : null });
  const client = {
    get: vi.fn(async (path: string) => {
      const name = path.split('?')[0]!;
      return structuredClone(name.endsWith('/kinds') ? { kinds: [kind], limits } : name.endsWith('/workflows') ? { workflows: [summary()] } : detail());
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
      return { number: stored.number, by: null, at };
    },
  };
  const onChange = vi.fn();
  const result = render(WorkflowHost, { props: { config, editor: { client: client as unknown as WorkflowClient, onChange, formatInstant: () => 'then', ...props } } });
  return { ...result, client, sent, stored, onChange, user: userEvent.setup() };
}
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
    await screen.findByText(/Somebody else saved this workflow/);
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
    await screen.findByText('The answer did not arrive. The version shown here is the one in force now.');
    expect(client.get.mock.calls.length).toBe(reads + 1);
    expect(sent.filter((call) => call.path.includes('/publish')).map((call) => call.confirmable)).toEqual([true, true]);
  });

  it('says which drawing is on the screen when an earlier version is taken over unsaved changes', async () => {
    const { user, client } = mount();
    const get = client.get.getMockImplementation()!;
    client.get.mockImplementation(async (path: string) => (path.endsWith('/versions') ? { versions: [{ number: 1, by: null, at }] } : path.endsWith('/versions/1') ? { number: 1, definition: drawn('Old') } : get(path)) as never);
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
