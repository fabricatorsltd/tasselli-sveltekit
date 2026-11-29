import { expect, test, type Browser } from '@playwright/test';

// A new browser's first page renders three server loads in parallel, each opening the context and handing out the
// CSRF token. They must agree on one id, so the token in the page belongs to the cookie the browser keeps and the
// first write is admitted.
const trials = 5;

async function coldVisit(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/sign-in/password');
  const tokens = JSON.parse((await page.getByTestId('tokens').textContent())!) as string[];
  const cookies = (await context.cookies()).filter((cookie) => cookie.name === '__Host-app-context');
  return { context, page, tokens, cookies };
}

test('the parallel loads of a new browser hand out one token, and the first sign-in is admitted', async ({ browser }) => {
  for (let trial = 0; trial < trials; trial++) {
    const { context, page, tokens, cookies } = await coldVisit(browser);
    expect(new Set(tokens).size, `trial ${trial}: one token across the loads`).toBe(1);
    expect(cookies, `trial ${trial}: one context cookie`).toHaveLength(1);
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(page.getByTestId('outcome'), `trial ${trial}: the first write is admitted`).toHaveText('200 signedIn');
    // The sign-in rotated the context: the next render hands out one new token, for the new cookie.
    const rotated = (await context.cookies()).filter((cookie) => cookie.name === '__Host-app-context');
    expect(rotated[0]!.value, `trial ${trial}: the sign-in moved the context`).not.toBe(cookies[0]!.value);
    await page.reload();
    const after = JSON.parse((await page.getByTestId('tokens').textContent())!) as string[];
    expect(new Set(after).size).toBe(1);
    expect(after[0]).not.toBe(tokens[0]);
    await context.close();
  }
});

test('two new browsers at the same time get separate ids', async ({ browser }) => {
  const [first, second] = await Promise.all([coldVisit(browser), coldVisit(browser)]);
  expect(first.cookies[0]!.value).not.toBe(second.cookies[0]!.value);
  expect(first.tokens[0]).not.toBe(second.tokens[0]);
  await Promise.all([first.context.close(), second.context.close()]);
});
