import { fireEvent, render, screen } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { createRawSnippet } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import Button from './Button.svelte';
import Field from './Field.svelte';
import Select from './Select.svelte';

describe('Button', () => {
  const children = createRawSnippet(() => ({ render: () => '<span>Save</span>' }));

  it('is a native button that submits nothing unless told to, and passes attributes and handlers on', async () => {
    const onclick = vi.fn();
    const { rerender } = render(Button, { props: { children, onclick, 'aria-describedby': 'why', class: 'mine' } });
    const button = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect([button.type, button.getAttribute('aria-describedby')]).toEqual(['button', 'why']);
    expect([...button.classList]).toEqual(expect.arrayContaining(['kit-button', 'kit-button--neutral', 'mine']));
    await userEvent.setup().click(button);
    expect(onclick).toHaveBeenCalledOnce();
    await rerender({ children, type: 'submit', tone: 'danger', small: true });
    expect(button.type).toBe('submit');
    expect([...button.classList]).toEqual(expect.arrayContaining(['kit-button--danger', 'kit-button--small']));
  });

  it('keeps the focus while it is aria-disabled', () => {
    render(Button, { props: { children, 'aria-disabled': true } });
    const button = screen.getByRole('button', { name: 'Save' });
    button.focus();
    expect(document.activeElement).toBe(button);
  });
});

describe('Field', () => {
  it('names the input with a real label', () => {
    render(Field, { props: { label: 'Email', name: 'email', type: 'email' } });
    const input = screen.getByLabelText('Email') as HTMLInputElement;
    expect(input.type).toBe('email');
    expect(input.name).toBe('email');
  });

  it('gives two fields of the same name distinct ids', () => {
    render(Field, { props: { label: 'One', name: 'dup' } });
    render(Field, { props: { label: 'Two', name: 'dup' } });
    expect((screen.getByLabelText('One') as HTMLInputElement).id).not.toBe((screen.getByLabelText('Two') as HTMLInputElement).id);
  });

  it('ties the hint and the live error region to the input', async () => {
    const { rerender } = render(Field, { props: { label: 'Name', name: 'n', hint: 'As on your passport.' } });
    const input = screen.getByLabelText('Name');
    const described = input
      .getAttribute('aria-describedby')!
      .split(' ')
      .map((id) => document.getElementById(id));
    expect(described[0]?.textContent).toBe('As on your passport.');
    expect(described[1]?.getAttribute('aria-live')).toBe('polite');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    await rerender({ label: 'Name', name: 'n', hint: 'As on your passport.', error: 'Too short.' });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(described[1]?.textContent).toBe('Too short.');
  });

  it('keeps the product own aria-describedby ids next to the hint and the error', () => {
    render(Field, { props: { label: 'Code', name: 'c', hint: 'Six digits.', 'aria-describedby': 'policy' } });
    const ids = screen.getByLabelText('Code').getAttribute('aria-describedby')!.split(' ');
    expect(ids[0]).toBe('policy');
    expect(ids).toHaveLength(3);
  });

  it('marks a required field for sighted users only and keeps the native required attribute', () => {
    render(Field, { props: { label: 'Name', name: 'n', required: true } });
    const input = screen.getByLabelText(/Name/) as HTMLInputElement;
    expect(input.required).toBe(true);
    expect(document.querySelector('.kit-field__mark')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('updates a bound value when typing, passes native attributes and renders the suffix', async () => {
    const suffix = createRawSnippet(() => ({ render: () => '<button type="button">Show</button>' }));
    render(Field, { props: { label: 'Password', name: 'p', type: 'password', autocomplete: 'current-password', maxlength: 8, value: '', suffix, class: 'mine' } });
    const input = screen.getByLabelText('Password') as HTMLInputElement;
    await userEvent.setup().type(input, 'secret');
    expect(input.value).toBe('secret');
    expect(input.getAttribute('autocomplete')).toBe('current-password');
    expect(input.maxLength).toBe(8);
    expect(screen.getByRole('button', { name: 'Show' })).toBeTruthy();
    expect(document.querySelector('.kit-field')?.classList.contains('mine')).toBe(true);
  });

  it('takes a date as an ISO date, with its bounds, and is empty while there is none', async () => {
    const onchange = vi.fn();
    render(Field, { props: { label: 'Start', name: 'start', type: 'date', value: '2026-03-31', min: '2026-01-01', max: '2026-12-31', onchange } });
    const input = screen.getByLabelText('Start') as HTMLInputElement;
    expect([input.type, input.value, input.min, input.max]).toEqual(['date', '2026-03-31', '2026-01-01', '2026-12-31']);
    await fireEvent.input(input, { target: { value: '2026-04-01' } });
    await fireEvent.change(input);
    expect([input.value, onchange.mock.calls.length]).toEqual(['2026-04-01', 1]);
    await fireEvent.input(input, { target: { value: '' } });
    expect(input.value).toBe('');
  });

  it('can be disabled', () => {
    render(Field, { props: { label: 'Name', name: 'n', disabled: true } });
    expect((screen.getByLabelText('Name') as HTMLInputElement).disabled).toBe(true);
  });
});

describe('Select', () => {
  const options = [
    { value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Beta', disabled: true },
    { value: 'c', label: 'Gamma' },
  ];

  it('is labelled and lists the options, with disabled ones disabled', () => {
    render(Select, { props: { label: 'Letter', options, value: 'c' } });
    const select = screen.getByLabelText('Letter') as HTMLSelectElement;
    expect([...select.options].map((option) => option.textContent)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(select.options[1]?.disabled).toBe(true);
    expect(select.value).toBe('c');
  });

  it('keeps a real label when it is hidden, so the control stays named', () => {
    render(Select, { props: { label: 'Letter', options, hideLabel: true } });
    const label = document.querySelector('label')!;
    expect(label.textContent).toBe('Letter');
    expect(label.classList.contains('kit-select__label--hidden')).toBe(true);
    expect(screen.getByRole('combobox', { name: 'Letter' })).toBeTruthy();
  });

  it('reports a change through the bound value and onchange', async () => {
    const onchange = vi.fn();
    render(Select, { props: { label: 'Letter', options, value: 'a', onchange } });
    const select = screen.getByLabelText('Letter') as HTMLSelectElement;
    await userEvent.setup().selectOptions(select, 'c');
    expect(onchange).toHaveBeenCalledWith('c');
    expect(select.value).toBe('c');
  });

  it('adds a disabled placeholder from the catalog or from a prop', () => {
    const first = render(Select, { props: { label: 'Letter', options, placeholder: true } });
    const select = screen.getByLabelText('Letter') as HTMLSelectElement;
    expect(select.options[0]?.textContent).toBe('Select an option');
    expect(select.options[0]?.disabled).toBe(true);
    expect(select.value).toBe('');
    first.unmount();
    render(Select, { props: { label: 'Letter', options, placeholder: 'Pick one' } });
    expect((screen.getByLabelText('Letter') as HTMLSelectElement).options[0]?.textContent).toBe('Pick one');
  });

  it('ties the hint and the error to the control and marks it invalid', () => {
    render(Select, { props: { label: 'Letter', options, hint: 'Any letter.', error: 'Choose one.' } });
    const select = screen.getByLabelText('Letter');
    expect(select.getAttribute('aria-invalid')).toBe('true');
    const text = select
      .getAttribute('aria-describedby')!
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent);
    expect(text).toEqual(['Any letter.', 'Choose one.']);
  });

  it('accepts a class, the fill and small variants and the disabled state', async () => {
    render(Select, { props: { label: 'Letter', options, class: 'mine', fill: true, size: 'small', disabled: true } });
    const root = document.querySelector('.kit-select')!;
    expect(root.classList.contains('mine')).toBe(true);
    expect(root.classList.contains('kit-select--fill')).toBe(true);
    expect(root.classList.contains('kit-select--small')).toBe(true);
    expect((screen.getByLabelText('Letter') as HTMLSelectElement).disabled).toBe(true);
    await fireEvent.change(screen.getByLabelText('Letter'));
  });
});
