<script lang="ts">
  // The ceremony components against the real presentation client; the spec answers the `/api` calls it makes
  // (page.route), so the wire shapes are the BFF's. `?scene=` picks what the page shows.
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import AuthFlow from '@tasselli/sveltekit-ui/AuthFlow.svelte';
  import ChangePassword from '@tasselli/sveltekit-ui/ChangePassword.svelte';
  import ConfirmDialog from '@tasselli/sveltekit-ui/ConfirmDialog.svelte';
  import CopyValue from '@tasselli/sveltekit-ui/CopyValue.svelte';
  import EmailConfirmation from '@tasselli/sveltekit-ui/EmailConfirmation.svelte';
  import LinkPassword from '@tasselli/sveltekit-ui/LinkPassword.svelte';
  import NotificationBell from '@tasselli/sveltekit-ui/NotificationBell.svelte';
  import NotificationPreferences from '@tasselli/sveltekit-ui/NotificationPreferences.svelte';
  import { createNotificationFeed } from '@tasselli/sveltekit-ui/notifications';
  import SecurityPanel from '@tasselli/sveltekit-ui/SecurityPanel.svelte';
  import StepUpDialog from '@tasselli/sveltekit-ui/StepUpDialog.svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import WebhookSubscriptions, { type WebhookAction } from '@tasselli/sveltekit-ui/WebhookSubscriptions.svelte';

  const params = new URLSearchParams(location.search);
  const scene = params.get('scene') ?? 'stepup';
  const client = createClient();
  // The presentation client is the notification client as it is: svelte-check proves the structural fit.
  const notifications = createNotificationFeed(client, { scope: 'team:1', spreadMs: 0 });
  let result = $state('none');
  let panel = $state(true);
  // `&hide=rotate&hide=deliveries` hides those actions; a `hide-action` event hides one more while the page is open.
  let hidden = $state(params.getAll('hide') as WebhookAction[]);
  addEventListener('hide-action', (event) => (hidden = [...hidden, (event as CustomEvent<WebhookAction>).detail]));
</script>

<UiProvider {client}>
  <main>
    {#if scene === 'stepup'}
      <button type="button" data-testid="before">Before</button>
      <StepUpDialog />
      <ConfirmDialog title="Delete protected?" label="Protected delete" action={() => client.operation('/protected')} onDone={() => (result = 'deleted')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'auth'}
      <AuthFlow providers={['google']} providerLabel={() => 'Google'} onSignedIn={() => (result = 'signed-in')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'auth-identifier'}
      <AuthFlow passkeyByLogin onSignedIn={() => (result = 'signed-in')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'auth-autofill'}
      <AuthFlow passkeyAutofill onSignedIn={() => (result = 'signed-in')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'confirm-email'}
      <EmailConfirmation onConfirmed={() => (result = 'confirmed')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'replace-app'}
      <StepUpDialog />
      <SecurityPanel sessions={false} recoveryReplacement />
    {:else if scene === 'change-password'}
      <StepUpDialog />
      <ChangePassword headingLevel={1} onChanged={({ restrictionLifted }) => (result = restrictionLifted ? 'lifted' : 'changed')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'security'}
      <StepUpDialog />
      {#if panel}<SecurityPanel sessions={false} />{/if}
      <button type="button" onclick={() => (panel = false)}>Close the panel</button>
    {:else if scene === 'sessions'}
      <StepUpDialog />
      <SecurityPanel onSignedOut={() => (result = 'signed-out')} />
      <output data-testid="result">{result}</output>
    {:else if scene === 'recovery-codes'}
      <StepUpDialog />
      <SecurityPanel sessions={false} appName="Example" account="ada@example.com" recoveryCodesFilename="example-recovery-codes.txt" />
    {:else if scene === 'no-recovery-codes'}
      <StepUpDialog />
      <SecurityPanel recoveryCodes={false} />
    {:else if scene === 'copy-value'}
      <CopyValue name="the key" value={'JBSW  Y3DP\nEHPK 3PXP'} />
      <CopyValue name="the codes" value={'aaaa-1111\nbbbb-2222'} download={{ filename: 'codes.txt', content: () => 'aaaa-1111\nbbbb-2222\n' }}>
        <ul aria-label="Codes"><li><code>aaaa-1111</code></li><li><code>bbbb-2222</code></li></ul>
      </CopyValue>
    {:else if scene === 'notifications'}
      <header class="bar"><button type="button">Menu</button><NotificationBell feed={notifications} removable={params.has('removable')} /></header>
      <NotificationPreferences scope="team:1" timeZone="Europe/Rome" />
    {:else if scene === 'webhooks'}
      <WebhookSubscriptions hiddenActions={hidden} />
    {:else if scene === 'link-password'}
      <LinkPassword onDone={() => (result = 'saved')} />
      <output data-testid="result">{result}</output>
    {/if}
  </main>
</UiProvider>

<style>
  .bar {
    display: flex;
    justify-content: space-between;
  }
</style>
