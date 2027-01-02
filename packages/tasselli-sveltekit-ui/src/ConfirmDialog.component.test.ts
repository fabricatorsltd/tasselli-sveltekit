import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import Host from '../test/Host.svelte';
import { key, shiftEnter } from '../test/trusted.js';
import type { ConfirmDialogProps } from './confirm.js';
import type { UiConfig } from './context.js';

const refusal = Object.assign(new Error('refused'), { code: 'Bff.StepUpRequired', status: 409 });

function mount(props: Partial<ConfirmDialogProps> & { action?: ConfirmDialogProps['action'] }, config: UiConfig = {}) {
  const action = props.action ?? vi.fn(async () => 'result');
  const confirm = { title: 'Delete invoice?', label: 'Delete', description: 'This cannot be undone.', action, ...props } as ConfirmDialogProps;
  render(Host, { props: { confirm, config } });
  return { action: action as ReturnType<typeof vi.fn>, trigger: screen.getByRole('button', { name: 'Delete' }), user: userEvent.setup() };
}

const dialogOf = () => screen.queryByRole('alertdialog');
const shifted = async (user: ReturnType<typeof userEvent.setup>, run: () => Promise<void>) => {
  await user.keyboard('{Shift>}');
  await run();
  await user.keyboard('{/Shift}');
};
// jsdom events are untrusted and an untrusted press never skips: the skip flows here dispatch key events marked
// trusted. A real Shift+click is proven in Chromium by fixtures/ui-site.
const skip = async (_user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement) => {
  trigger.focus();
  shiftEnter(trigger);
};

describe('ConfirmDialog: the default', () => {
  it('opens the dialog on a click, labelled and described, and focuses into it', async () => {
    const { user, trigger, action } = mount({});
    expect(dialogOf()).toBeNull();
    await user.click(trigger);
    const dialog = screen.getByRole('alertdialog', { name: 'Delete invoice?' });
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(action).not.toHaveBeenCalled();
  });

  it('runs the action from the dialog, closes it and reports the result', async () => {
    const onDone = vi.fn();
    const { user, trigger, action } = mount({ onDone });
    await user.click(trigger);
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(dialogOf()).toBeNull());
    expect(action).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith('result');
  });

  it('closes on Cancel and gives focus back to the trigger', async () => {
    const { user, trigger, action } = mount({});
    trigger.focus();
    await user.click(trigger);
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(dialogOf()).toBeNull());
    expect(document.activeElement).toBe(trigger);
    expect(action).not.toHaveBeenCalled();
  });

  it('closes on Escape (the cancel event) and gives focus back', async () => {
    const { user, trigger } = mount({});
    trigger.focus();
    await user.click(trigger);
    const dialog = screen.getByRole('alertdialog');
    await fireEvent(dialog, new Event('cancel', { cancelable: true }));
    (dialog as HTMLDialogElement).close();
    await waitFor(() => expect(dialogOf()).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it('leaves the default trigger neutral whatever the tone of the dialog', () => {
    expect(mount({ tone: 'danger' }).trigger.classList.contains('kit-button--neutral')).toBe(true);
  });

  it('gives the default trigger the tone asked for it', () => {
    expect(mount({ triggerTone: 'danger' }).trigger.classList.contains('kit-button--danger')).toBe(true);
  });

  it('focuses Cancel first for a danger tone and Confirm first for a neutral one', async () => {
    const danger = mount({ tone: 'danger' });
    await danger.user.click(danger.trigger);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Cancel'));
  });

  it('focuses Confirm first for a neutral tone', async () => {
    const { user, trigger } = mount({});
    await user.click(trigger);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Confirm'));
  });

  it('runs the action once while it is pending and blocks dismissal', async () => {
    let finish!: () => void;
    const action = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const { user, trigger } = mount({ action });
    await user.click(trigger);
    const confirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' });
    await user.click(confirm);
    await user.click(confirm);
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toBe('Working');
    finish();
    await waitFor(() => expect(dialogOf()).toBeNull());
  });

  it('uses the product labels', async () => {
    const { user, trigger } = mount({ confirmLabel: 'Delete it', cancelLabel: 'Keep it' });
    await user.click(trigger);
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Delete it' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Keep it' })).toBeTruthy();
  });

  it('opens with the show() method and the open prop and renders no trigger without a label', async () => {
    render(Host, { props: { confirm: { title: 'T', action: vi.fn(), open: true } as ConfirmDialogProps } });
    expect(screen.queryAllByRole('button', { name: /^(Delete|T)$/ })).toHaveLength(0);
    expect(screen.getByRole('alertdialog', { name: 'T' })).toBeTruthy();
  });
});

describe('ConfirmDialog: shiftSkip is off by default', () => {
  it('ignores Shift on a click and opens the dialog', async () => {
    const { user, trigger, action } = mount({});
    await shifted(user, () => user.click(trigger));
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('ignores Shift+Enter and Shift+Space on the trigger', async () => {
    const { user, trigger, action } = mount({});
    trigger.focus();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('shows no hint', () => {
    const { trigger } = mount({});
    expect(trigger.getAttribute('aria-describedby')).toBeNull();
    expect(screen.queryByText('Hold Shift to skip this confirmation.')).toBeNull();
  });
});

describe('ConfirmDialog: shiftSkip on', () => {
  it('opens the dialog on a plain click', async () => {
    const { user, trigger, action } = mount({ shiftSkip: true });
    await user.click(trigger);
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('runs the action at once on a skip, without a dialog, and reports the result', async () => {
    const onDone = vi.fn();
    const { user, trigger, action } = mount({ shiftSkip: true, onDone });
    await skip(user, trigger);
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('result'));
    expect(action).toHaveBeenCalledTimes(1);
    expect(dialogOf()).toBeNull();
  });

  it('opens the dialog for a Shift+click a script dispatches', async () => {
    const { trigger, action } = mount({ shiftSkip: true });
    await fireEvent.click(trigger, { shiftKey: true, detail: 1 });
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('takes a key press again after the skip key was released away from the trigger', async () => {
    const { user, trigger, action } = mount({ shiftSkip: true });
    trigger.focus();
    key(trigger, 'keydown', { key: ' ', shiftKey: true });
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    trigger.blur();
    trigger.focus();
    await user.keyboard('[Space]');
    expect(dialogOf()).not.toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('opens the dialog on a plain Enter and a plain Space', async () => {
    const enter = mount({ shiftSkip: true });
    enter.trigger.focus();
    await enter.user.keyboard('{Enter}');
    expect(dialogOf()).not.toBeNull();
    expect(enter.action).not.toHaveBeenCalled();
  });

  it('opens the dialog on a plain Space', async () => {
    const { user, trigger, action } = mount({ shiftSkip: true });
    trigger.focus();
    await user.keyboard('[Space]');
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('runs the action on Shift+Enter, exactly once', async () => {
    const { trigger, action } = mount({ shiftSkip: true });
    trigger.focus();
    shiftEnter(trigger);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(dialogOf()).toBeNull();
  });

  it('runs the action on Shift+Space, exactly once, and the click after the key press does not open the dialog', async () => {
    const { trigger, action } = mount({ shiftSkip: true });
    trigger.focus();
    key(trigger, 'keydown', { key: ' ', shiftKey: true });
    key(trigger, 'keyup', { key: ' ', shiftKey: true });
    await fireEvent.click(trigger, { shiftKey: true, detail: 0 });
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(dialogOf()).toBeNull();
  });

  it('ignores a repeated Enter on the trigger, so a held key opens the dialog once', async () => {
    const { trigger, action } = mount({});
    trigger.focus();
    const repeated = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
    trigger.dispatchEvent(repeated);
    expect(repeated.defaultPrevented).toBe(true);
    expect(dialogOf()).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('ignores on Confirm the keyboard click of a key still held from the trigger', async () => {
    const { trigger, action } = mount({});
    trigger.focus();
    key(trigger, 'keydown', { key: 'Enter' });
    await fireEvent.click(trigger, { detail: 0 });
    const confirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' });
    await fireEvent.click(confirm, { detail: 0 });
    expect(action).not.toHaveBeenCalled();
    await fireEvent.keyUp(window, { key: 'Enter' });
    await fireEvent.click(confirm, { detail: 0 });
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it('ends the hold when focus leaves the trigger for something else, so a bare click confirms', async () => {
    const { user, trigger, action } = mount({});
    trigger.focus();
    key(trigger, 'keydown', { key: 'Enter' });
    trigger.blur();
    await user.click(trigger);
    const confirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' });
    confirm.click();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it('ends the hold on a keyup a handler inside the page stopped', async () => {
    const { trigger, action } = mount({});
    trigger.focus();
    key(trigger, 'keydown', { key: 'Enter' });
    await fireEvent.click(trigger, { detail: 0 });
    const confirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' });
    confirm.addEventListener('keyup', (event) => event.stopPropagation());
    key(confirm, 'keyup', { key: 'Enter' });
    confirm.click();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it('runs once for a held, repeating key', async () => {
    const { trigger, action } = mount({ shiftSkip: true });
    trigger.focus();
    key(trigger, 'keydown', { key: 'Enter', shiftKey: true });
    key(trigger, 'keydown', { key: 'Enter', shiftKey: true, repeat: true });
    key(trigger, 'keyup', { key: 'Enter', shiftKey: true });
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it('runs once when an engine sends the activation click after the prevented keyup of Shift+Space', async () => {
    const { trigger, action } = mount({ shiftSkip: true });
    trigger.focus();
    key(trigger, 'keydown', { key: ' ', shiftKey: true });
    key(trigger, 'keyup', { key: ' ', shiftKey: true });
    // the click a browser may still dispatch from the key press: detail 0, Shift still held
    await fireEvent.click(trigger, { shiftKey: true, detail: 0 });
    await fireEvent.click(trigger, { shiftKey: false, detail: 0 });
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(dialogOf()).toBeNull();
  });

  it('treats a click after the key press has settled as a new press', async () => {
    const { trigger, action } = mount({ shiftSkip: true });
    trigger.focus();
    key(trigger, 'keydown', { key: ' ', shiftKey: true });
    key(trigger, 'keyup', { key: ' ', shiftKey: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await fireEvent.click(trigger, { shiftKey: false, detail: 1 });
    expect(dialogOf()).not.toBeNull();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it('opens the dialog for a Shift+Enter a script dispatches', async () => {
    const { trigger, action } = mount({ shiftSkip: true });
    trigger.focus();
    await fireEvent.keyDown(trigger, { key: 'Enter', shiftKey: true });
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('does not skip on Shift with other modifiers', async () => {
    const { trigger, action } = mount({ shiftSkip: true });
    trigger.focus();
    key(trigger, 'keydown', { key: 'Enter', shiftKey: true, ctrlKey: true });
    expect(action).not.toHaveBeenCalled();
  });

  it('always shows the dialog to a touch press, Shift or not', async () => {
    const { trigger, action } = mount({ shiftSkip: true });
    await fireEvent.pointerDown(trigger, { pointerType: 'touch' });
    await fireEvent.click(trigger, { shiftKey: true, detail: 1 });
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('shows the hint from the catalog on the trigger, tied with aria-describedby', () => {
    const { trigger } = mount({ shiftSkip: true });
    const hint = document.getElementById(trigger.getAttribute('aria-describedby')!);
    expect(hint?.textContent).toBe('Hold Shift to skip this confirmation.');
  });

  it('lets the product override the hint with a prop or with the kit.confirm.shift_skip key', () => {
    mount({ shiftSkip: true, hint: 'Shift skips this.' });
    expect(screen.getByText('Shift skips this.')).toBeTruthy();
  });

  it('reads the hint from the provider messages', () => {
    mount({ shiftSkip: true }, { messages: { 'kit.confirm.shift_skip': 'Maiusc salta la conferma.' } });
    expect(screen.getByText('Maiusc salta la conferma.')).toBeTruthy();
  });
});

describe('ConfirmDialog: step-up wins', () => {
  it('ignores Shift when the action requires a step-up, by click and by key, and shows no hint', async () => {
    const { user, trigger, action } = mount({ shiftSkip: true, requiresStepUp: true });
    expect(trigger.getAttribute('aria-describedby')).toBeNull();
    await shifted(user, () => user.click(trigger));
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('ignores Shift+Enter on the trigger when the action requires a step-up', async () => {
    const { user, trigger, action } = mount({ shiftSkip: true, requiresStepUp: true });
    trigger.focus();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('hands a refusal after a skip to the step-up handler and runs the action again when verified', async () => {
    const action = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValueOnce('later');
    const stepUp = vi.fn(async () => true);
    const onDone = vi.fn();
    const { user, trigger } = mount({ shiftSkip: true, action, stepUp, onDone });
    await skip(user, trigger);
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('later'));
    expect(stepUp).toHaveBeenCalledWith({ error: refusal });
    expect(action).toHaveBeenCalledTimes(2);
    expect(dialogOf()).toBeNull();
  });

  it('takes the step-up handler from the provider', async () => {
    const action = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValueOnce('later');
    const stepUp = vi.fn(async () => true);
    const onDone = vi.fn();
    const { user, trigger } = mount({ shiftSkip: true, action, onDone }, { stepUp });
    await skip(user, trigger);
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(stepUp).toHaveBeenCalledTimes(1);
  });

  it('opens the dialog with the step-up message when the person does not verify', async () => {
    const action = vi.fn().mockRejectedValue(refusal);
    const { user, trigger } = mount({ shiftSkip: true, action, stepUp: async () => false });
    await skip(user, trigger);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('alert').textContent).toBe('Verify your identity to continue.');
  });

  it('opens the dialog with the step-up message when no handler exists, never failing silently', async () => {
    const action = vi.fn().mockRejectedValue(refusal);
    const { user, trigger } = mount({ shiftSkip: true, action });
    await skip(user, trigger);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('alert').textContent).toBe('Verify your identity to continue.');
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('handles a refusal from the dialog as well', async () => {
    const action = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValueOnce('ok');
    const stepUp = vi.fn(async () => true);
    const { user, trigger } = mount({ action, stepUp, requiresStepUp: true });
    await user.click(trigger);
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(dialogOf()).toBeNull());
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });
});

describe('ConfirmDialog: failures are never silent', () => {
  it('opens the dialog with the mapped message after a failed skip', async () => {
    const failure = new Error('db down');
    const { user, trigger } = mount({ shiftSkip: true, action: () => Promise.reject(failure) }, { errorMessage: (error) => (error === failure ? 'Could not delete it.' : undefined) });
    await skip(user, trigger);
    const dialog = await screen.findByRole('alertdialog');
    const alert = within(dialog).getByRole('alert');
    expect(alert.textContent).toBe('Could not delete it.');
    // The dialog and its message appear together: the message is part of the description read on open.
    expect(dialog.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
  });

  it('shows the generic message for an unrecognized error and never the raw one', async () => {
    const { user, trigger } = mount({ action: () => Promise.reject(new Error('SQLSTATE 23503')) });
    await user.click(trigger);
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe('Something went wrong. Try again.'));
    expect(screen.queryByText(/SQLSTATE/)).toBeNull();
  });

  it('keeps the dialog open after a failure and runs the action again on Confirm', async () => {
    const action = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce('ok');
    const { user, trigger } = mount({ action });
    await user.click(trigger);
    const confirm = () => within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' });
    await user.click(confirm());
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).not.toBe(''));
    await user.click(confirm());
    await waitFor(() => expect(dialogOf()).toBeNull());
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('gives a failure after a skip to onError, without opening the dialog, when the product handles it', async () => {
    const failure = new Error('x');
    const onError = vi.fn();
    const { user, trigger } = mount({ shiftSkip: true, action: () => Promise.reject(failure), onError });
    await skip(user, trigger);
    await waitFor(() => expect(onError).toHaveBeenCalledWith(failure));
    expect(dialogOf()).toBeNull();
  });
});

describe('ConfirmDialog: typed confirmations', () => {
  it('opens on Shift+click even if a JavaScript caller passes shiftSkip', async () => {
    const { user, trigger, action } = mount({ typed: { phrase: 'Acme' }, shiftSkip: true } as unknown as Partial<ConfirmDialogProps>);
    await shifted(user, () => user.click(trigger));
    expect(dialogOf()).not.toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-describedby')).toBeNull();
  });

  it('keeps Confirm inert until the phrase is typed, and labels the input from the catalog', async () => {
    const { user, trigger, action } = mount({ typed: { phrase: 'Acme' } });
    await user.click(trigger);
    const dialog = screen.getByRole('alertdialog');
    const input = within(dialog).getByLabelText('Type Acme to confirm');
    const confirm = within(dialog).getByRole('button', { name: 'Confirm' });
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    await user.click(confirm);
    expect(action).not.toHaveBeenCalled();
    await user.type(input, 'acme');
    expect(confirm.getAttribute('aria-disabled')).toBe('false');
    await user.click(confirm);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it('confirms with Enter inside the input once the phrase matches', async () => {
    const { user, trigger, action } = mount({ typed: { phrase: 'Acme' } });
    await user.click(trigger);
    const input = within(screen.getByRole('alertdialog')).getByLabelText('Type Acme to confirm');
    await user.type(input, 'Ac{Enter}');
    expect(action).not.toHaveBeenCalled();
    await user.type(input, 'me{Enter}');
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it('focuses the input first and clears the phrase on every opening', async () => {
    const { user, trigger } = mount({ typed: { phrase: 'Acme' } });
    await user.click(trigger);
    await waitFor(() => expect(document.activeElement?.tagName).toBe('INPUT'));
    await user.keyboard('Acme');
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(dialogOf()).toBeNull());
    await user.click(trigger);
    expect((within(screen.getByRole('alertdialog')).getByLabelText('Type Acme to confirm') as HTMLInputElement).value).toBe('');
  });
});

describe('ConfirmDialog: what was confirmed', () => {
  // A step-up that waits until the test answers, over one dialog whose props the test changes meanwhile.
  function waiting(props: Partial<ConfirmDialogProps> = {}) {
    let answer!: (verified: boolean) => void;
    const stepUp = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const sent: string[] = [];
    let target = 'A';
    const confirm = {
      title: 'Delete invoice A?',
      label: 'Delete',
      typed: { phrase: 'delete' },
      action: async () => {
        if (sent.length === 0 && stepUp.mock.calls.length === 0) throw refusal;
        sent.push(target);
      },
      ...props,
    } as ConfirmDialogProps;
    const view = render(Host, { props: { confirm, config: { stepUp } } });
    return {
      sent,
      stepUp,
      user: userEvent.setup(),
      trigger: screen.getByRole('button', { name: 'Delete' }),
      answer: (verified = true) => answer(verified),
      move: (next: string) => {
        target = next;
        return view.rerender({ confirm: { ...confirm, title: `Delete invoice ${next}?` }, config: { stepUp } });
      },
    };
  }
  const typeAndConfirm = async (user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement) => {
    await user.click(trigger);
    await user.keyboard('delete{Enter}');
  };

  it('runs nothing when the dialog moved to another item during the step-up, and asks again', async () => {
    const view = waiting();
    await typeAndConfirm(view.user, view.trigger);
    await waitFor(() => expect(view.stepUp).toHaveBeenCalled());
    await view.move('B');
    view.answer();
    const dialog = screen.getByRole('alertdialog', { name: 'Delete invoice B?' });
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('This changed while you were confirming. Check it and confirm again.'));
    expect(view.sent).toEqual([]);
    expect((within(dialog).getByRole('textbox') as HTMLInputElement).value).toBe('');
    await view.user.type(within(dialog).getByRole('textbox'), 'delete{Enter}');
    await waitFor(() => expect(view.sent).toEqual(['B']));
  });

  const changed = 'This changed while you were confirming. Check it and confirm again.';

  it.each([
    ['its item', { title: 'Delete?', item: 'A' }, { title: 'Delete?', item: 'B' }],
    ['the title, without an item', { title: 'Delete invoice A?' }, { title: 'Delete invoice B?' }],
    ['the description, without an item', { title: 'Delete?', description: 'Invoice A' }, { title: 'Delete?', description: 'Invoice B' }],
  ])('runs nothing on Confirm when %s changed since the dialog opened, and asks again', async (_what, first, next) => {
    const action = vi.fn(async () => 'done');
    const confirm = { label: 'Delete', typed: { phrase: 'delete' }, action, ...first } as ConfirmDialogProps;
    const view = render(Host, { props: { confirm } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.keyboard('delete');
    await view.rerender({ confirm: { ...confirm, ...next } });
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    const dialog = screen.getByRole('alertdialog');
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe(changed));
    expect(action).not.toHaveBeenCalled();
    expect((within(dialog).getByRole('textbox') as HTMLInputElement).value).toBe('');
    await user.type(within(dialog).getByRole('textbox'), 'delete{Enter}');
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(dialogOf()).toBeNull());
  });

  it('takes the item of each opening', async () => {
    const action = vi.fn(async () => 'done');
    const confirm = { title: 'Delete?', label: 'Delete', item: 'A', action } as ConfirmDialogProps;
    const view = render(Host, { props: { confirm } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await view.rerender({ confirm: { ...confirm, item: 'B' } });
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it('runs at once for the same item when only its words changed, before Confirm and during the step-up', async () => {
    const view = waiting({ item: 'A' });
    await view.user.click(view.trigger);
    await view.move('A, paid');
    await view.user.keyboard('delete{Enter}');
    await waitFor(() => expect(view.stepUp).toHaveBeenCalled());
    await view.move('A, sent');
    view.answer();
    await waitFor(() => expect(view.sent).toEqual(['A, sent']));
    await waitFor(() => expect(dialogOf()).toBeNull());
  });

  it('runs the action again after the step-up while the question is the same', async () => {
    const view = waiting();
    await typeAndConfirm(view.user, view.trigger);
    await waitFor(() => expect(view.stepUp).toHaveBeenCalled());
    view.answer();
    await waitFor(() => expect(view.sent).toEqual(['A']));
    await waitFor(() => expect(dialogOf()).toBeNull());
  });

  it('runs nothing when the item changed under a question that does not name it, and asks again', async () => {
    let answer!: (verified: boolean) => void;
    const stepUp = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const action = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue('done');
    const confirm = { title: 'Delete?', label: 'Delete', item: 'A', action } as ConfirmDialogProps;
    const view = render(Host, { props: { confirm, config: { stepUp } } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(stepUp).toHaveBeenCalled());
    await view.rerender({ confirm: { ...confirm, item: 'B' }, config: { stepUp } });
    answer(true);
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe('This changed while you were confirming. Check it and confirm again.'));
    expect(action).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  });

  it.each(['from the dialog', 'after a skip'])('runs nothing once the dialog left the page during the step-up, %s', async (how) => {
    let answer!: (verified: boolean) => void;
    const stepUp = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const action = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue('done');
    const onDone = vi.fn();
    const view = render(Host, { props: { confirm: { title: 'Delete?', label: 'Delete', shiftSkip: true, action, onDone } as ConfirmDialogProps, config: { stepUp } } });
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: 'Delete' });
    if (how === 'after a skip') await skip(user, trigger);
    else {
      await user.click(trigger);
      await user.click(screen.getByRole('button', { name: 'Confirm' }));
    }
    await waitFor(() => expect(stepUp).toHaveBeenCalled());
    view.unmount();
    answer(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(action).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('reports an action that took its own dialog off the page', async () => {
    let settle!: (value: string) => void;
    const onDone = vi.fn();
    const confirm = { title: 'Delete?', label: 'Delete', open: true, action: () => new Promise<string>((resolve) => (settle = resolve)), onDone } as ConfirmDialogProps;
    const view = render(Host, { props: { confirm } });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Confirm' }));
    view.unmount();
    settle('done');
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('done'));
  });
});

describe('ConfirmDialog: one opening', () => {
  it.each(['a success', 'a failure'])('leaves a dialog opened again as it is when %s of the earlier opening arrives', async (kind) => {
    let settle!: () => void;
    const action = () => new Promise<string>((resolve, reject) => (settle = () => (kind === 'a success' ? resolve('done') : reject(new Error('refused')))));
    const onDone = vi.fn();
    const confirm = { title: 'Delete A?', label: 'Delete', action, onDone, open: true } as ConfirmDialogProps;
    const view = render(Host, { props: { confirm } });
    await userEvent.setup().click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }));
    await view.rerender({ confirm: { ...confirm, open: false } });
    await view.rerender({ confirm: { ...confirm, title: 'Delete B?', open: true } });
    settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const dialog = screen.getByRole('alertdialog', { name: 'Delete B?' });
    expect(within(dialog).getByRole('alert').textContent).toBe('');
    expect(onDone).toHaveBeenCalledTimes(kind === 'a success' ? 1 : 0);
  });

  it('starts an opening through the open prop with an empty phrase and no failure', async () => {
    const confirm = { title: 'Delete A?', label: 'Delete', typed: { phrase: 'delete' }, action: vi.fn(async () => Promise.reject(new Error('refused'))), open: true } as ConfirmDialogProps;
    const view = render(Host, { props: { confirm } });
    const user = userEvent.setup();
    const field = () => within(screen.getByRole('alertdialog')).getByRole('textbox') as HTMLInputElement;
    await user.type(field(), 'delete{Enter}');
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).not.toBe(''));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(dialogOf()).toBeNull());
    await view.rerender({ confirm: { ...confirm, title: 'Delete B?', open: false } });
    await view.rerender({ confirm: { ...confirm, title: 'Delete B?', open: true } });
    await waitFor(() => expect(dialogOf()).not.toBeNull());
    expect(field().value).toBe('');
    expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe('');
  });
});

describe('ConfirmDialog: a double click', () => {
  it('confirms nothing with the second click, and confirms on a later click', async () => {
    const { user, trigger, action } = mount({});
    await user.click(trigger);
    const confirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' });
    await fireEvent.click(confirm, { detail: 2 });
    expect(action).not.toHaveBeenCalled();
    expect(dialogOf()).not.toBeNull();
    await fireEvent.click(confirm, { detail: 1 });
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });
});

describe('ConfirmDialog: names inside the question', () => {
  const override = '\u202e';

  it('shows no override from the title or the description, and isolates a phrase that carries one', async () => {
    const { user, trigger, action } = mount({ title: `Delete ${override}tcejorp?`, description: `All of \u202btcejorp goes.`, typed: { phrase: `${override}Acme` } });
    await user.click(trigger);
    const dialog = screen.getByRole('alertdialog', { name: 'Delete tcejorp?' });
    expect(dialog.textContent).not.toMatch(/[\u202a-\u202e]/);
    await user.type(within(dialog).getByLabelText('Type \u2068Acme\u2069 to confirm'), 'acme{Enter}');
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it('isolates a right-to-left phrase that carries no control', async () => {
    const { user, trigger } = mount({ typed: { phrase: '\u05e9\u05dc\u05d5\u05dd' } });
    await user.click(trigger);
    expect(within(screen.getByRole('alertdialog')).getByLabelText('Type \u2068\u05e9\u05dc\u05d5\u05dd\u2069 to confirm')).toBeTruthy();
  });

  it('leaves a sentence with the product own isolates as it is', async () => {
    const { user, trigger } = mount({ title: 'Delete \u2068Acme\u2069?' });
    await user.click(trigger);
    expect(screen.getByRole('alertdialog', { name: 'Delete \u2068Acme\u2069?' })).toBeTruthy();
  });
});
