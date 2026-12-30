import { createClient } from '@tasselli/presentation/client';

// The browser of the static application: the client of the Kit against the routes the web handler serves on this origin.
const client = createClient();
const status = document.querySelector('[data-testid="status"]')!;
const show = async () => (status.textContent = (await client.state()).status);

document.querySelector('form')!.addEventListener('submit', async (event) => {
  event.preventDefault();
  const { login, password } = Object.fromEntries(new FormData(event.target as HTMLFormElement));
  await client.operation('/login/password', { login, password });
  await show();
});
await show();
