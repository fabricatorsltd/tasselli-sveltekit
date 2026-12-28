import { expect, test, type Page } from '@playwright/test';
import { authenticated, bff, refusal } from './ceremonies.js';
import { definition, host, kind, large } from './workflows.js';

const url = '/workflows.html';
const shots = process.env.FIXTURE_UI_SHOTS;
const shot = async (page: Page, name: string, fullPage = true) => void (shots && (await page.screenshot({ path: `${shots}/${name}.png`, fullPage, animations: 'disabled' })));
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const puts = (sent: { method: string; body: any }[]) => sent.filter((item) => item.method === 'PUT').map((item) => item.body);
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

/** Presses Tab until the control has focus, as a person without a mouse does. */
async function tabTo(page: Page, name: string, role: 'button' | 'textbox' | 'combobox' | 'checkbox' = 'button') {
  const target = page.getByRole(role, { name, exact: true }).first();
  for (let press = 0; press < 150; press += 1) {
    if (await target.evaluate((element) => element === document.activeElement).catch(() => false)) return target;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Tab never reached ${role} ${name}`);
}

test('a state, a transition and a condition are drawn, saved and published with the keyboard alone', async ({ page }) => {
  const at = await host(page);
  await page.goto(url);
  await expect(page.getByRole('heading', { name: 'Workflows' })).toBeVisible();
  await tabTo(page, 'Name of the new state', 'textbox');
  await page.keyboard.type('On hold');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('group', { name: /^State .*On hold/ }).getByRole('textbox', { name: /^English/ })).toBeFocused();
  await tabTo(page, 'Name of the new transition', 'textbox');
  await page.keyboard.type('Pause');
  await page.keyboard.press('Enter');
  const form = page.getByRole('group', { name: /^Transition .*Pause/ });
  await expect(form.getByRole('checkbox', { name: 'From any state' })).toBeFocused();
  await page.keyboard.press('Space');
  await tabTo(page, 'To', 'combobox');
  await page.keyboard.type('On hold');
  await tabTo(page, 'Add who may make it', 'combobox');
  await page.keyboard.type('Role: Team');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(form.getByRole('listitem').filter({ hasText: 'Role: Team lead' })).toBeVisible();
  await tabTo(page, 'Add a condition');
  await page.keyboard.press('Enter');
  await expect(form.getByRole('combobox', { name: 'Field' })).toBeFocused();
  await page.keyboard.type('Priority');
  await page.keyboard.press('Tab');
  await page.keyboard.type('is one of');
  await tabTo(page, 'Add an option', 'combobox');
  await page.keyboard.type('High');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await shot(page, 'transition');
  await tabTo(page, 'Save draft');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Draft saved. It has no problems.')).toBeVisible();
  const [saved] = puts(at.sent);
  expect(saved.revision).toBe(3);
  expect(saved.definition.states.at(-1)).toEqual({ key: 'on-hold', label: { en: 'On hold' }, category: 'in-progress' });
  expect(saved.definition.transitions.at(-1)).toEqual({ key: 'pause', from: '*', to: 'on-hold', label: { en: 'Pause' }, who: [{ role: 'lead' }], when: { all: [{ field: 'priority', is: 'one-of', value: ['high'] }] } });
  // Nothing else moved, and what the Kit does not know is still there.
  expect(saved.definition.transitions.slice(0, 5)).toEqual(definition().transitions);
  await tabTo(page, 'Publish');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog', { name: 'Publish this workflow?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Publish' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Version 3 is published.')).toBeVisible();
  await expect(button(page, 'Publish')).toBeFocused();
  expect(at.sent.find((item) => item.path === '/workflows/w1/publish')?.body).toEqual({ revision: 4 });
  // A published state can be retired and no longer removed.
  await expect(button(page, /^Remove .*On hold/)).toHaveCount(0);
});

test('states are put in order and taken away with the focus kept', async ({ page }) => {
  await host(page);
  await page.goto(url);
  await button(page, /^Move .*Closed.* up$/).click();
  await expect(button(page, /^Move .*Closed.* up$/)).toBeFocused();
  await expect(page.getByText('Now 3 of 4.')).toBeAttached();
  await button(page, /^Remove .*Take it/).click();
  await expect(button(page, /^Edit .*Ask the customer/)).toBeFocused();
  await expect(page.getByText('Unsaved changes')).toBeVisible();
});

test('each problem is shown where it is, and leads there', async ({ page }) => {
  const at = await host(page);
  at.check = () => [
    { code: 'Workflows.Problem.InvalidPlaceholder', path: '$.transitions[1].then[0].mail.title.it', max: null },
    { code: 'Workflows.Problem.UnknownRole', path: '$.transitions[3].who[1]', max: null },
    { code: 'Workflows.Problem.TooLong', path: '$.states[0].label.en', max: 160 },
  ];
  await page.goto(url);
  await page.getByRole('combobox', { name: 'New items start in' }).selectOption('working');
  await button(page, 'Save draft').click();
  await expect(page.getByRole('heading', { name: '3 problems' })).toBeVisible();
  await expect(page.getByText('Draft saved, with 3 problems.')).toBeVisible();
  await button(page, /^Transition .*Ask the customer/).click();
  const subject = page.getByRole('group', { name: 'Subject' }).getByRole('textbox', { name: /Italian/ });
  await expect(subject).toBeFocused();
  await expect(subject).toHaveAccessibleDescription(/does not exist, or a brace is not closed/);
  await shot(page, 'problems');
  await subject.fill('Su');
  await expect(page.getByRole('heading', { name: '2 problems' })).toBeVisible();
  await button(page, /^Transition .*Close/).click();
  const role = button(page, /^Remove .*Role: Team lead/);
  await expect(role).toHaveAccessibleDescription('This role does not exist any more.');
  await button(page, 'Publish').click();
  await expect(page.getByRole('heading', { name: '3 problems' })).toBeFocused();
  expect(at.sent.some((item) => item.path.endsWith('/publish'))).toBe(false);
});

test('an effect whose action is not chosen yet leads to the list of actions', async ({ page }) => {
  const at = await host(page);
  at.elsewhere((next) => (next.transitions[1].then = [{ action: '' }]));
  // As the host answers it: the whole effect, not its action.
  at.check = () => [{ code: 'Workflows.Problem.InvalidEntry', path: '$.transitions[1].then[0]', max: null }];
  await page.goto(url);
  await button(page, /^Transition .*Ask the customer/).click();
  const action = page.getByRole('combobox', { name: 'Action', exact: true });
  await expect(action).toBeFocused();
  await expect(action).toHaveAccessibleDescription('Fill this in.');
});

test('a draft somebody else saved is never overwritten, and neither drawing is lost', async ({ page }) => {
  const at = await host(page);
  await page.goto(url);
  await page.getByRole('textbox', { name: 'Name of the new state' }).fill('Mine');
  await button(page, 'Add state').click();
  at.elsewhere((theirs) => (theirs.states[0].label.en = 'Theirs'));
  await button(page, 'Save draft').click();
  await expect(page.getByText(/This workflow changed after you opened it/)).toBeVisible();
  await expect(button(page, /^Edit .*Mine/)).toBeVisible();
  await shot(page, 'conflict');
  // Pressing again does not get through either.
  await button(page, 'Save draft').click();
  await expect(page.getByText(/This workflow changed after you opened it/)).toBeVisible();
  expect(puts(at.sent).map((item) => item.revision)).toEqual([3, 3]);
  await button(page, 'Read again').click();
  await expect(button(page, /^Edit .*Theirs/)).toBeVisible();
  await expect(button(page, /^Edit .*Mine/)).toHaveCount(0);
  await button(page, 'Show: my changes').click();
  await expect(button(page, /^Edit .*Mine/)).toBeVisible();
  await button(page, 'Show: the latest saved').click();
  await expect(button(page, /^Edit .*Theirs/)).toBeVisible();
  await button(page, 'Show: my changes').click();
  await button(page, 'Save draft').click();
  await expect(page.getByText('Draft saved. It has no problems.')).toBeVisible();
  expect(puts(at.sent).at(-1).revision).toBe(4);
});

test('a publication that lost the race says so and publishes nothing', async ({ page }) => {
  const at = await host(page);
  at.elsewhere(() => {});
  await page.goto(url);
  await button(page, 'Publish').click();
  at.elsewhere(() => {});
  const dialog = page.getByRole('alertdialog', { name: 'Publish this workflow?' });
  await dialog.getByRole('button', { name: 'Publish' }).click();
  await expect(dialog.getByText(/This workflow changed after you opened it/)).toBeVisible();
  await page.keyboard.press('Escape');
  await button(page, 'Read again').click();
  await expect(page.getByText('This is the workflow as it is now.')).toBeVisible();
  // Nothing was changed here, so nothing is kept as the changes of the person.
  await expect(button(page, /^Show: /)).toHaveCount(0);
});

test('what the host does not offer is not in the page', async ({ page }) => {
  const plain = definition();
  plain.transitions = [plain.transitions[0]];
  await host(page, { definition: plain, kind: kind({ roles: [], marks: [], triggers: [], actions: [], webhooks: [], notifications: false, mail: false, startEffects: false, variants: [] }) });
  await page.goto(url);
  await button(page, /^Edit .*Take it/).click();
  await expect(page.getByText('The application offers nothing to do here.')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Made by the application when' })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Add who may make it' }).locator('option', { hasText: 'Role' })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Variant' })).toHaveCount(0);
  await button(page, /^Edit .*New/).click();
  await expect(page.getByRole('group', { name: 'Marks' })).toHaveCount(0);
  await expect(page.getByText('What happens when an item is created:')).toHaveCount(0);
});

test('a placeholder goes where the caret was, and an action asks for its settings', async ({ page }) => {
  const at = await host(page);
  await page.goto(url);
  await button(page, /^Edit .*Ask the customer/).click();
  const text = page.getByRole('group', { name: 'Text', exact: true }).getByRole('textbox', { name: /English/ });
  await text.focus();
  await text.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(3, 3));
  await page.getByRole('combobox', { name: 'Value from the item' }).nth(1).selectOption('priority');
  await button(page, 'Insert the value into: Text').click();
  await expect(text).toHaveValue('We {priority}need to know more.');
  await expect(text).toBeFocused();
  await page.getByRole('combobox', { name: 'Add something that happens' }).first().selectOption({ label: 'Action of the application' });
  await button(page, 'Add something that happens').first().click();
  await button(page, 'Save draft').click();
  await expect(page.getByText('Draft saved. It has no problems.')).toBeVisible();
  const { start } = puts(at.sent)[0].definition;
  // The first list in the page is the one of the start.
  expect(start.then).toHaveLength(1);
  await page.getByRole('combobox', { name: 'Action', exact: true }).selectOption('assign-team');
  await expect(page.getByText('Every move that runs this needs the permission: tickets.assign. So does a move that the application makes.')).toBeVisible();
  await page.getByRole('combobox', { name: 'Team', exact: true }).selectOption('support');
  await button(page, 'Save draft').click();
  await expect.poll(() => puts(at.sent).at(-1).definition.start.then).toEqual([{ action: 'assign-team', parameters: { team: 'support' } }]);
});

test('an earlier version becomes unsaved changes, with the states published since retired', async ({ page }) => {
  const at = await host(page);
  await page.goto(url);
  await button(page, 'Earlier versions').click();
  await button(page, 'Look at version 1').click();
  await expect(page.getByRole('heading', { name: 'Version 1' })).toBeFocused();
  await shot(page, 'versions', false);
  await button(page, 'Use as a draft').click();
  await expect(page.getByText(/came along as retired: 2\./)).toBeVisible();
  await button(page, 'Save draft').click();
  await expect.poll(() => puts(at.sent).length).toBe(1);
  expect(puts(at.sent)[0].definition.states.map((state: any) => [state.key, state.retired])).toEqual([['new', undefined], ['working', undefined], ['waiting', true], ['closed', true]]);
});

test('a draft somebody else saved is not thrown away either', async ({ page }) => {
  const at = await host(page);
  at.elsewhere(() => {});
  await page.goto(url);
  await expect(page.getByText('Draft', { exact: true })).toBeVisible();
  at.elsewhere((theirs) => (theirs.states[0].label.en = 'Theirs'));
  await button(page, 'Discard').click();
  const dialog = page.getByRole('alertdialog', { name: 'Discard the draft?' });
  await dialog.getByRole('button', { name: 'Discard' }).click();
  await expect(dialog.getByText('This workflow changed after you opened it. Read it again.')).toBeVisible();
  await page.keyboard.press('Escape');
  await button(page, 'Read again').click();
  await expect(button(page, /^Edit .*Theirs/)).toBeVisible();
});

test('a duration stays as it is typed', async ({ page }) => {
  const plain = definition();
  plain.transitions[3].when.all = [{ field: 'answered', is: 'older-than', value: 'PT3H' }];
  const at = await host(page, { definition: plain });
  await page.goto(url);
  await button(page, /^Edit .*Close\W*$/).click();
  const amount = page.getByRole('spinbutton', { name: 'Amount' });
  await amount.fill('');
  await amount.pressSequentially('245');
  await expect(amount).toHaveValue('245');
  await expect(page.getByRole('combobox', { name: 'Unit' })).toHaveValue('H');
  await button(page, 'Save draft').click();
  await expect.poll(() => puts(at.sent).at(-1)?.definition.transitions[3].when.all[0].value).toBe('PT245H');
});

test('a variant gets its own workflow, and loses it with the draft', async ({ page }) => {
  await host(page);
  await page.goto(url);
  const variant = page.getByRole('combobox', { name: 'Variant' });
  await variant.selectOption('bug');
  await button(page, 'Give it its own workflow').click();
  await expect(page.getByText('Never published', { exact: true })).toBeVisible();
  await expect(button(page, /^Remove .*New/)).toHaveCount(0);
  await button(page, 'Discard').click();
  await page.getByRole('alertdialog', { name: 'Discard the draft?' }).getByRole('button', { name: 'Discard' }).click();
  await expect(button(page, 'Give it its own workflow')).toBeVisible();
  await expect(page.getByText('The workflow is gone.')).toBeVisible();
});

test('another workflow does not open over unsaved changes without a question', async ({ page }) => {
  await host(page);
  await page.goto(url);
  await button(page, /^Remove .*Take it/).click();
  const variant = page.getByRole('combobox', { name: 'Variant' });
  await variant.selectOption('bug');
  await page.getByRole('alertdialog', { name: 'Leave your changes?' }).getByRole('button', { name: 'Cancel' }).click();
  await expect(variant).toHaveValue('');
  await expect(page.getByText('Unsaved changes')).toBeVisible();
  await variant.selectOption('bug');
  await page.getByRole('alertdialog', { name: 'Leave your changes?' }).getByRole('button', { name: 'Leave without saving' }).click();
  await expect(button(page, 'Give it its own workflow')).toBeVisible();
  await expect(variant).toHaveValue('bug');
});

test('the diagram reads as a list to a screen reader', async ({ page }) => {
  await host(page);
  await page.goto(url);
  const outline = page.getByRole('list', { name: 'Diagram' });
  await expect(outline.getByRole('listitem').first()).toHaveText('New (To do, start): Take it leads to Working on it');
  await expect(outline.getByRole('listitem').nth(1)).toHaveText(/^Working on it \(In progress\): Ask the customer leads to Waiting for the customer; Close leads to Closed; Reopen leads to New$/);
  await expect(page.getByRole('group', { name: 'Diagram' }).locator('svg[aria-hidden="true"]')).toHaveCount(1);
});

test('fits 320 pixels with long names, in the light and in the dark', async ({ page }) => {
  const long = definition();
  long.states[1].label.en = 'Waiting for the supplier to confirm the delivery date of the replacement';
  long.states[2].label.en = 'Donaudampfschifffahrtselektrizitaetenhauptbetriebswerkbauunterbeamtengesellschaft';
  long.transitions[1].label.en = 'Rindfleischetikettierungsueberwachungsaufgabenuebertragungsgesetz';
  await page.setViewportSize({ width: 320, height: 800 });
  const at = await host(page, { definition: long });
  at.elsewhere(() => {});
  at.check = () => [{ code: 'Workflows.Problem.UnknownRole', path: '$.transitions[1].who[0]', max: null }];
  await page.goto(url);
  await button(page, /^Edit .*Rindfleisch/).click();
  expect(await fits(page)).toBe(true);
  await shot(page, 'narrow');
  await button(page, /^Edit .*Close\W*$/).click();
  expect(await fits(page)).toBe(true);
  await shot(page, 'narrow-conditions');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'dark');
  // The text of a button stands out from its ground once the colors have changed.
  const contrast = () =>
    button(page, 'Discard').evaluate((element) => {
      const channel = (color: string) => Number(/[\d.]+/.exec(color.replace(/^\w+\(/, ''))![0]);
      const style = getComputedStyle(element);
      return [style.color, style.backgroundColor, Math.abs(channel(style.color) - channel(style.backgroundColor)) > (style.color.startsWith('rgb') ? 100 : 0.4)];
    });
  await expect.poll(async () => (await contrast())[2]).toBe(true);
  expect(await fits(page)).toBe(true);
  await page.emulateMedia({ colorScheme: 'light' });
  await shot(page, 'wide');
});

test('100 states and 200 transitions stay quick to edit', async ({ page }) => {
  await host(page, { definition: large() });
  await page.goto(url);
  await expect(button(page, /^Edit .*State 100\b/)).toBeVisible();
  await button(page, /^Edit .*State 50\b/).click();
  const name = page.getByRole('group', { name: /^State .*State 50/ }).getByRole('textbox', { name: /^Name/ });
  const slowest = await name.evaluate(async (element: HTMLInputElement) => {
    let longest = 0;
    for (const letter of 'renamed') {
      const start = performance.now();
      element.value += letter;
      element.dispatchEvent(new InputEvent('input', { bubbles: true }));
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
      longest = Math.max(longest, performance.now() - start);
    }
    return longest;
  });
  console.log(`slowest letter: ${Math.round(slowest)} ms`);
  expect(slowest).toBeLessThan(1000);
  await expect(page.getByText('There are 64, and no more fit.')).toBeVisible();
  // The diagram shows the state that is open.
  await expect(page.locator('.kit-flow-diagram__node--active')).toBeInViewport();
  await shot(page, 'large', false);
  await page.locator('.kit-flow-diagram').first().screenshot(shots ? { path: `${shots}/large-diagram.png` } : {});
  expect(await fits(page)).toBe(true);
});

test('Italian', async ({ page }) => {
  await host(page);
  await page.goto(`${url}?it`);
  await button(page, /^Modifica .*Chiudi/).click();
  await expect(page.getByText('Sono vere tutte queste').first()).toBeAttached();
  await shot(page, 'italian');
});

const closed = { key: 'closed', label: 'Closed', category: 2, marks: [], retired: false };
const working = { key: 'working', label: 'Working on it', category: 1, marks: [], retired: false };
const ready = { state: working, transitions: [{ key: 'close', label: 'Close', to: closed, allowed: false, message: 'Finish the open tasks first.' }, { key: 'ask', label: 'Ask the customer', to: { ...working, key: 'waiting', label: 'Waiting' }, allowed: true, message: null }] };

test('the buttons of an entity: a move, and a button whose conditions are not met', async ({ page }) => {
  const sent = await bff(page, { 'GET /state': { body: authenticated() }, 'GET /tickets/7/workflow': { body: ready }, 'POST /tickets/7/moves': { body: { state: { ...working, key: 'waiting', label: 'Waiting' }, transitions: [] } } });
  await page.goto(`${url}?ticket`);
  const close = button(page, 'Close');
  await expect(close).toHaveAttribute('aria-disabled', 'true');
  await expect(close).toHaveAccessibleDescription('Finish the open tasks first.');
  await close.focus();
  await page.keyboard.press('Enter');
  expect(sent.some((item) => item.method === 'POST')).toBe(false);
  await shot(page, 'actions');
  await button(page, 'Ask the customer').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Moved to Waiting.')).toBeVisible();
  await expect(page.getByText('State Waiting')).toBeFocused();
  expect(sent.find((item) => item.method === 'POST')?.body).toEqual({ transition: 'ask', from: 'working' });
});

test('the buttons of an entity: somebody else moved it first', async ({ page }) => {
  let reads = 0;
  await bff(page, { 'GET /state': { body: authenticated() }, 'GET /tickets/7/workflow': () => ({ body: (reads += 1) === 1 ? ready : { state: closed, transitions: [] } }), 'POST /tickets/7/moves': refusal('Workflows.Changed') });
  await page.setViewportSize({ width: 320, height: 600 });
  await page.goto(`${url}?ticket`);
  await button(page, 'Ask the customer').click();
  await expect(page.getByText('Somebody else moved this first. It is now in Closed.')).toBeVisible();
  await expect(button(page, 'Ask the customer')).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  await shot(page, 'actions-moved');
});

const passable = { state: working, transitions: [{ ...ready.transitions[0], canOverride: true }, ready.transitions[1]] };
const reasonDialog = (page: Page) => page.getByRole('dialog', { name: /Close.*: write a reason/ });

test('the buttons of an entity: a reason passes the conditions, with the keyboard alone', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
  const sent = await bff(page, { 'GET /state': { body: authenticated() }, 'GET /tickets/7/workflow': { body: passable }, 'POST /tickets/7/moves': { body: { state: closed, transitions: [] } } });
  await page.goto(`${url}?ticket`);
  const close = await tabTo(page, 'Close');
  await expect(close).toHaveAccessibleDescription('Finish the open tasks first. You can still do it if you write a reason.');
  await shot(page, 'override-offer');
  await page.keyboard.press('Enter');
  const dialog = reasonDialog(page);
  await expect(dialog).toHaveAccessibleDescription(/Finish the open tasks first\./);
  const reason = dialog.getByRole('textbox', { name: /^Reason/ });
  await expect(reason).toBeFocused();
  // Escape leaves nothing behind, and focus is on the button again.
  await page.keyboard.type('Draft');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(close).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(reason).toHaveValue('');
  await tabTo(page, 'Confirm');
  await page.keyboard.press('Enter');
  await expect(reason).toBeFocused();
  await expect(reason).toHaveAccessibleDescription(/Fill this in\./);
  await shot(page, 'override-missing', false);
  await page.keyboard.type('The customer called.');
  await tabTo(page, 'Confirm');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Moved to Closed.')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('State Closed')).toBeFocused();
  const moves = sent.filter((item) => item.method === 'POST');
  expect(moves.map((item) => [item.path, item.body])).toEqual([['/tickets/7/moves', { transition: 'close', from: 'working', reason: 'The customer called.' }]]);
  expect(page.url()).not.toContain('customer');
  expect(errors).toEqual([]);
});

test('the buttons of an entity: a double click opens the dialog, and one in it makes one move', async ({ page }) => {
  const sent = await bff(page, { 'GET /state': { body: authenticated() }, 'GET /tickets/7/workflow': { body: passable }, 'POST /tickets/7/moves': { body: { state: closed, transitions: [] } } });
  await page.setViewportSize({ width: 320, height: 600 });
  await page.goto(`${url}?ticket`);
  await button(page, 'Close').dblclick();
  const dialog = reasonDialog(page);
  await expect(dialog).toBeVisible();
  const reason = dialog.getByRole('textbox', { name: /^Reason/ });
  await expect(reason).not.toHaveAttribute('aria-invalid', 'true');
  await reason.fill('Why');
  expect(await fits(page)).toBe(true);
  await shot(page, 'override-narrow', false);
  await dialog.getByRole('button', { name: 'Confirm' }).dblclick();
  await expect(page.getByText('Moved to Closed.')).toBeVisible();
  expect(sent.filter((item) => item.method === 'POST')).toHaveLength(1);
});

test('the buttons of an entity: a refused reason closes the dialog, with focus back on the button', async ({ page }) => {
  let reads = 0;
  await bff(page, { 'GET /state': { body: authenticated() }, 'GET /tickets/7/workflow': () => ({ body: (reads += 1) === 1 ? passable : ready }), 'POST /tickets/7/moves': refusal('Workflows.ConditionNotMet') });
  await page.goto(`${url}?ticket`);
  await button(page, 'Close').click();
  const dialog = reasonDialog(page);
  await dialog.getByRole('textbox', { name: /^Reason/ }).fill('Why');
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText('The conditions for this move are not met.')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(button(page, 'Close')).toBeFocused();
  await expect(button(page, 'Close')).toHaveAttribute('aria-disabled', 'true');
  expect(reads).toBe(2);
});

test('the buttons of an entity: a state that changes under the step-up drops the reason, with focus on the new state', async ({ page }) => {
  let reads = 0;
  const sent = await bff(page, {
    'GET /state': { body: authenticated() },
    'GET /tickets/7/workflow': () => ({ body: (reads += 1) === 1 ? passable : { state: { ...working, key: 'waiting', label: 'Waiting' }, transitions: [] } }),
    'POST /tickets/7/moves': refusal('Bff.StepUpRequired'),
    'POST /reauthentication/password': { body: { state: null } },
  });
  await page.goto(`${url}?ticket`);
  await button(page, 'Close').click();
  await reasonDialog(page).getByRole('textbox', { name: /^Reason/ }).fill('Why');
  await reasonDialog(page).getByRole('button', { name: 'Confirm' }).click();
  const password = page.getByRole('dialog', { name: 'Verify your identity' }).getByLabel('Password');
  await expect(password).toBeFocused();
  await page.evaluate(() => void (location.hash = 'again'));
  await expect(reasonDialog(page)).toHaveCount(0);
  await password.fill('right');
  await password.press('Enter');
  await expect(page.getByText('This changed while you were confirming. Check it and confirm again.')).toBeVisible();
  await expect(page.getByText('State Waiting')).toBeFocused();
  expect(sent.filter((item) => item.path === '/tickets/7/moves')).toHaveLength(1);
});

test('who may pass the conditions is chosen under them, and goes away with the last one', async ({ page }) => {
  const at = await host(page);
  await page.goto(url);
  await button(page, /^Edit .*Close\W*$/).click();
  const pass = await tabTo(page, 'Can be passed with a reason', 'checkbox');
  await page.keyboard.press('Space');
  await expect(pass).toBeChecked();
  const who = page.getByRole('group', { name: 'Who may pass the conditions' });
  await tabTo(page, 'Add who may pass the conditions', 'combobox');
  await page.keyboard.type('Role: Team');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(who.getByRole('listitem')).toHaveText(/Role: Team lead/);
  await shot(page, 'override-editor');
  await page.setViewportSize({ width: 320, height: 800 });
  expect(await fits(page)).toBe(true);
  await shot(page, 'override-editor-narrow');
  await button(page, 'Save draft').click();
  await expect.poll(() => puts(at.sent).at(-1)?.definition.transitions[3].override).toEqual({ who: [{ role: 'lead' }] });
  await button(page, 'Remove all the conditions').click();
  await expect(pass).toHaveCount(0);
  await expect(button(page, 'Add a condition')).toBeFocused();
  await button(page, 'Save draft').click();
  await expect.poll(() => puts(at.sent).length).toBe(2);
  expect(Object.keys(puts(at.sent)[1].definition.transitions[3])).toEqual(['key', 'from', 'to', 'label', 'who', 'message', 'later']);
});
