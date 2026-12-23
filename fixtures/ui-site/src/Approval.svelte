<script lang="ts">
  // The QR approval with the device key, to look at: `approval.html?step=sign-in|step-up&state=waiting|opened|refused|
  // expired&lang=en|it&theme=light|dark&qr=off`. A client in the page stands in for the BFF, so it needs no spec and no
  // host: the first code ends as `state` says, and each one after it goes waiting, opened, approved.
  import AuthFlow from '@tasselli/sveltekit-ui/AuthFlow.svelte';
  import StepUpDialog from '@tasselli/sveltekit-ui/StepUpDialog.svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import type { CeremonyAuthState, CeremonyClient } from '@tasselli/sveltekit-ui/ceremony';
  import { kitMessagesIt } from '@tasselli/sveltekit-ui/messages/it';

  const query = new URLSearchParams(location.search);
  const step = query.get('step') ?? 'sign-in';
  const wanted = query.get('state') ?? 'waiting';
  const italian = query.get('lang') === 'it';
  document.documentElement.lang = italian ? 'it' : 'en';
  document.documentElement.dataset.theme = query.get('theme') ?? 'light';

  const signedIn: CeremonyAuthState = {
    status: 'authenticated',
    csrf: 'csrf-1',
    binding: 'binding-1',
    identity: {
      userId: 'u-1',
      session: { id: 's-1', assurance: 'multiFactor' },
      degradedRecovery: false,
      factors: { password: true, totp: false, passkeys: 0, recoveryCodes: true },
      mfa: { required: true, setupRequired: false, allowedFactors: ['deviceKey', 'deviceKeyApproval'] },
      password: { changeRequired: false, policy: { minimumLength: 12, maximumLength: 128, minimumCharacterClasses: 0 } },
      loginMethods: ['password'],
      stepUp: { assurance: 'multiFactor', methods: ['deviceKeyApproval'] },
      reauthentication: { password: false, providers: [] },
    },
  };
  let auth = $state.raw<CeremonyAuthState>(step === 'sign-in' ? { status: 'second-factor-required', methods: ['deviceKeyApproval', 'recovery'], expiresAt: Date.now() + 600_000, csrf: 'csrf-1' } : signedIn);
  let result = $state('none');
  let begins = 0;
  let polls = 0;

  const refuse = (code: string, status: number) => Promise.reject(Object.assign(new Error(code), { code, status }));
  const answers: Record<string, () => unknown> = {
    begin: () => {
      begins += 1;
      polls = 0;
      const approvalId = String.fromCharCode(64 + begins).repeat(43);
      const seconds = wanted === 'expired' && begins === 1 ? 1 : 120;
      return { state: null, value: { approvalId, link: `https://phone.example/approve#${approvalId}`, number: String(41 + begins), expiresAt: new Date(Date.now() + seconds * 1000).toISOString(), expiresInSeconds: seconds, retryAfterSeconds: 1 } };
    },
    poll: () => {
      polls += 1;
      const waiting = (status: string) => ({ state: null, value: { status, retryAfterSeconds: 1 } });
      if (begins === 1 && wanted === 'refused') return refuse('Authentication.ApprovalRefused', 409);
      if (begins === 1) return waiting(wanted === 'opened' ? 'opened' : 'pending');
      if (polls < 5) return waiting(polls < 3 ? 'pending' : 'opened');
      auth = signedIn;
      return step === 'sign-in' ? { state: auth, value: { status: 'signedIn' } } : { state: null };
    },
    cancel: () => ({ state: (auth = { status: 'anonymous', csrf: 'csrf-1' }) }),
  };
  const client = {
    state: async () => auth,
    operation: async (path: string) => answers[path === '/cancel' ? 'cancel' : path.endsWith('/complete') ? 'poll' : 'begin']!(),
    get: async () => Promise.reject(new Error('no reads')),
  } as unknown as CeremonyClient;

  // Stands in for the product's encoder: it looks like a QR code and holds nothing to scan.
  function qr(address: string): string {
    let seed = [...address].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) >>> 0, 7);
    const eye = (x: number, y: number) => `M${x} ${y}h7v7h-7zM${x + 1} ${y + 1}v5h5v-5zM${x + 2} ${y + 2}h3v3h-3z`;
    let path = eye(4, 4) + eye(26, 4) + eye(4, 26);
    for (let y = 4; y < 33; y++) {
      for (let x = 4; x < 33; x++) {
        seed = (seed * 1103515245 + 12345) >>> 0;
        const corner = (x < 12 && y < 12) || (x > 24 && y < 12) || (x < 12 && y > 24);
        if (!corner && (seed >>> 16) % 2 === 0) path += `M${x} ${y}h1v1h-1z`;
      }
    }
    return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 37 37" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h37v37H0z"/><path fill-rule="evenodd" d="${path}"/></svg>`)}`;
  }
</script>

<UiProvider {client} {...italian ? { messages: kitMessagesIt } : {}} {...query.get('qr') === 'off' ? {} : { qr }}>
  <main>
    {#if step === 'sign-in'}
      <AuthFlow initialState={auth} onSignedIn={() => (result = 'signed-in')} />
    {:else}
      <StepUpDialog open onVerified={() => (result = 'verified')} />
    {/if}
    <output data-testid="result" hidden={result === 'none'}>{result}</output>
  </main>
</UiProvider>

<style>
  :global(body) {
    margin: 0;
    background: var(--kit-color-surface);
    color: var(--kit-color-text);
    font-family: var(--kit-font-family);
  }
  main {
    max-width: 26rem;
    margin: 0 auto;
    padding: 2rem 1rem;
  }
  output:not([hidden]) {
    display: block;
    margin-top: 2rem;
    color: var(--kit-color-text-muted);
  }
</style>
