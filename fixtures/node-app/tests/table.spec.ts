import { expect, test, type Page } from '@playwright/test';

// The widths of the first two cells of a table's own rows, as a share of the row.
const shares = (page: Page, name: string) =>
  page.getByRole('table', { name, exact: true }).evaluate((table) => {
    const row = table.querySelector(':scope > [role="row"]')!;
    return [...row.children].map((cell) => Math.round((cell.getBoundingClientRect().width / row.getBoundingClientRect().width) * 100));
  });

test.use({ viewport: { width: 1800, height: 800 } });

test('a table keeps its columns where a policy refuses style attributes, once the page has started', async ({ page }) => {
  const html = await (await page.goto('/table?strict'))!.text();
  await expect.poll(() => shares(page, 'Template')).toEqual([75, 25]);
  expect(await shares(page, 'Equal')).toEqual([50, 50]);
  expect(await shares(page, 'Nested')).toEqual([50, 50]);
  expect(await shares(page, 'Wrapping')).toEqual([50, 50, 50, 50]);
  // The server writes a style on the tables with a template alone.
  expect(html.match(/<div class="kit-table [^>]*>/g)).toHaveLength(4);
  expect(html.match(/<div class="kit-table [^>]*style=[^>]*>/g)).toHaveLength(2);
});

test('without such a policy the server writes the columns, before any script', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1800, height: 800 } });
  const page = await context.newPage();
  await page.goto('/table');
  expect(await shares(page, 'Template')).toEqual([75, 25]);
  expect(await shares(page, 'Equal')).toEqual([50, 50]);
  expect(await shares(page, 'Nested')).toEqual([50, 50]);
  // Four cells on two tracks: two lines.
  expect(await shares(page, 'Wrapping')).toEqual([50, 50, 50, 50]);
  await context.close();
});
