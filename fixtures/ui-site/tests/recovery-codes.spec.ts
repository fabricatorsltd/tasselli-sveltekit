import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { authenticated, bff } from './ceremonies.js';

// The recovery codes of the shipped SecurityPanel in a real browser: grouped on one line each at a desktop and a phone
// width, and downloaded as a text file whose object URL is revoked once the download started.

const codes = ['0123456789ABCDEF0123456789ABCDEF', 'FEDCBA9876543210FEDCBA9876543210', '00112233445566778899AABBCCDDEEFF', 'A1B2C3D4E5F60718293A4B5C6D7E8F90'];
const grouped = codes.map((code) => code.match(/.{4}/g)!.join(' '));

async function generate(page: Page) {
  await bff(page, {
    'GET /state': { body: authenticated({ factors: { password: true, totp: true, passkeys: 0, recoveryCodes: false } }) },
    'GET /factors': { body: { state: null, value: [] } },
    'POST /factors/recovery-codes': { body: { state: null, value: { codes } } },
  });
  await page.goto('/ceremonies.html?scene=recovery-codes');
  await page.getByRole('button', { name: 'Generate recovery codes' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Generate' }).click();
  const list = page.getByRole('list', { name: 'Your recovery codes' });
  await expect(list.getByRole('listitem')).toHaveCount(codes.length);
  return list;
}

// Nothing wider than the page, no group of four split, and how many line boxes each code takes.
async function layout(page: Page) {
  return page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    groupsSplit: [...document.querySelectorAll('.kit-security__group')].filter((group) => group.getClientRects().length !== 1).length,
    lines: [...document.querySelectorAll('.kit-security__codes code')].map((code) => new Set([...code.querySelectorAll('.kit-security__group')].map((group) => Math.round(group.getBoundingClientRect().top))).size),
    columns: new Set([...document.querySelectorAll('.kit-security__codes li')].map((item) => Math.round(item.getBoundingClientRect().left))).size,
  }));
}

for (const [label, width, rootSize] of [['desktop', 1280, 16], ['phone', 375, 16], ['small phone', 320, 16], ['phone with 24px text', 375, 24], ['small phone with 24px text', 320, 24]] as const) {
  test(`shows the codes grouped, one per line, without overflow at ${label}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    if (rootSize !== 16) await page.addInitScript((size) => addEventListener('DOMContentLoaded', () => (document.documentElement.style.fontSize = `${size}px`)), rootSize);
    const list = await generate(page);
    await expect(list.getByRole('listitem')).toHaveText(grouped);
    const { overflow, groupsSplit, lines, columns } = await layout(page);
    expect({ overflow, groupsSplit, columns }).toEqual({ overflow: 0, groupsSplit: 0, columns: 1 });
    // A code takes one line where it fits; a narrow box breaks it between groups only.
    if (width === 1280) expect(lines).toEqual(codes.map(() => 1));
    await page.getByRole('region', { name: 'Recovery codes' }).screenshot({ path: info.outputPath(`codes-${width}-${rootSize}.png`) });
  });
}

test('downloads the codes as a text file and revokes its address', async ({ page }) => {
  await page.addInitScript(() => {
    const revoked: string[] = [];
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      revoke(url);
    };
    Object.assign(window, { revoked });
  });
  await generate(page);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download .txt with the recovery codes' }).click()]);
  expect(download.suggestedFilename()).toBe('example-recovery-codes.txt');
  const text = await readFile((await download.path())!, 'utf8');
  const lines = text.split('\n');
  expect(lines.slice(0, 2)).toEqual(['Example recovery codes', 'Account: ada@example.com']);
  expect(lines[2]).toMatch(/^Generated: \S/);
  expect(lines.slice(3)).toEqual(['Each code works once. Keep this file somewhere safe.', '', ...grouped, '']);
  await expect(page.getByRole('status').filter({ hasText: 'Download started: example-recovery-codes.txt' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { revoked: string[] }).revoked)).toEqual([download.url()]);
});
