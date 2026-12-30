<script lang="ts">
  import './theme.css';
  import { onMount, tick, untrack } from 'svelte';
  import { approvalOperations, beginApproval, watchApproval, type ApprovalCode, type ApprovalEnd, type ApprovalPurpose } from '@tasselli/ui-core/approval';
  import { getUiContext } from './context.js';
  import { drawnQr } from '@tasselli/ui-core/qr';
  import type { CeremonyAnswer, CeremonyClient } from './ceremony.js';
  import Button from './Button.svelte';
  import LinkButton from './LinkButton.svelte';

  // The code of a QR approval, asked for once it is on screen: the number, the QR code (or the link, on a phone and
  // without a renderer), the status and the time left. Not exported: the sign-in and the step-up dialog share it.
  interface Props {
    client: CeremonyClient;
    operation: keyof typeof approvalOperations;
    purpose?: ApprovalPurpose;
    /** Another request is running: no new code can be asked for. */
    locked?: boolean;
    /** The person moved to this method, maybe on the way to another: the code is asked for only if they stay. */
    moved?: boolean;
    /** The person asked for a new code: what an earlier step said no longer applies. */
    onrenew: () => void;
    onapproved: (answer: CeremonyAnswer) => void;
    onfailed: (error: unknown) => void;
  }
  let { client, operation, purpose = {}, locked = false, moved = false, onrenew, onapproved, onfailed }: Props = $props();

  const ui = getUiContext();
  let starting = $state(true);
  let code = $state<ApprovalCode | undefined>();
  let drawing = $state(false);
  let image = $state<string | undefined>();
  let opened = $state(false);
  let end = $state<ApprovalEnd | undefined>();
  let left = $state(0);
  // The person asked for the QR code where the link stands in its place; it stays for the codes after this one.
  let shown = $state(false);
  let box = $state<HTMLElement>();
  let picture = $state<HTMLImageElement>();
  let again = $state<HTMLButtonElement>();
  let gone = false;
  let stop: (() => void) | undefined;

  const endKeys = { refused: 'kit.approval.refused', expired: 'kit.approval.expired', spent: 'kit.approval.spent' } as const;
  const status = $derived(starting ? ui.t('kit.approval.starting') : code ? ui.t(opened ? 'kit.approval.opened' : 'kit.approval.waiting') : end ? ui.t(endKeys[end]) : '');
  const clock = $derived(`${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`);

  // Arrow keys check every radio they pass, and each code is an attempt of the login.
  const settleMs = 400;

  onMount(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (untrack(() => moved)) timer = setTimeout(() => void begin(), settleMs);
    else void begin();
    return () => {
      clearTimeout(timer);
      gone = true;
      stop?.();
    };
  });

  // The seconds left, counted from when the code arrived.
  $effect(() => {
    if (!code) return;
    const until = Date.now() + code.expiresInSeconds * 1000;
    const count = () => (left = Math.max(0, Math.ceil((until - Date.now()) / 1000)));
    count();
    const timer = setInterval(count, 1000);
    return () => clearInterval(timer);
  });

  // The code leaves the page; focus on it or its link moves to the button that asks for another.
  function over(why?: ApprovalEnd) {
    const focused = box?.contains(document.activeElement) === true;
    code = undefined;
    image = undefined;
    end = why;
    if (focused) void tick().then(() => again?.focus());
  }

  async function reveal() {
    shown = true;
    await tick();
    picture?.focus();
  }

  async function renew() {
    if (starting || locked) return;
    onrenew();
    await begin();
  }

  async function begin() {
    stop?.();
    over();
    starting = true;
    opened = false;
    try {
      const path = approvalOperations[operation];
      const next = await beginApproval(client, path, purpose);
      if (gone) return;
      left = next.expiresInSeconds;
      code = next;
      stop = watchApproval(client, path, next, {
        opened: () => (opened = true),
        approved: onapproved,
        ended: over,
        failed: (error) => {
          over();
          onfailed(error);
        },
      });
      drawing = true;
      void drawnQr(ui.qr, next.link).then((drawn) => {
        if (code?.approvalId !== next.approvalId) return;
        image = drawn;
        drawing = false;
      });
    } catch (error) {
      if (!gone) onfailed(error);
    } finally {
      starting = false;
    }
  }
</script>

<div class={['kit-approval', (image || drawing) && 'kit-approval--scan', image && shown && 'kit-approval--shown']} role="group" aria-label={ui.t('kit.auth.method_approval')} tabindex="-1" data-kit-initial>
  {#if code}
    <p class="kit-approval__text">
      <span class="kit-approval__wide">{ui.t('kit.approval.scan')}</span>
      <span class="kit-approval__narrow">{ui.t('kit.approval.open_hint')}</span>
    </p>
  {/if}
  <div bind:this={box} class="kit-approval__code">
    <div class="kit-approval__side">
      <!-- Always in the page, and written only when something changes: the number and each status are announced once. -->
      <div role="status" aria-atomic="false">
        {#if code}
          <p class="kit-approval__label">{ui.t('kit.approval.number')}</p>
          <p class="kit-approval__number">{code.number}</p>
        {/if}
        <p class={['kit-approval__status', end === 'refused' && 'kit-approval__status--refused']}>{status}</p>
      </div>
      {#if code}<p class="kit-approval__time" role="timer">{ui.t('kit.approval.expires', { time: clock })}</p>{/if}
    </div>
    {#if code}
      {#if image}<img bind:this={picture} tabindex="-1" class="kit-approval__qr kit-approval__wide" src={image} alt={ui.t('kit.approval.qr_alt')} width="180" height="180" />{/if}
      <!-- A tab of its own: without the app the link opens a page, and this one goes on waiting. -->
      <a class="kit-approval__open kit-approval__narrow" href={code.link} target="_blank" rel="noopener noreferrer">{ui.t('kit.approval.open')}</a>
      <!-- The app may be on another device: a tablet without it, or a zoomed page on a desktop. -->
      {#if image && !shown}<span class="kit-approval__narrow"><LinkButton onclick={reveal}>{ui.t('kit.approval.show_qr')}</LinkButton></span>{/if}
    {/if}
  </div>
  <Button bind:element={again} tone={starting || code ? 'neutral' : 'primary'} aria-disabled={starting || locked} onclick={renew}>{ui.t('kit.approval.new_code')}</Button>
</div>

<style>
  .kit-approval {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
    align-self: stretch;
  }
  .kit-approval:focus {
    outline: none;
  }
  .kit-approval p {
    margin: 0;
  }
  .kit-approval__code {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
  }
  .kit-approval__label,
  .kit-approval__time {
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-approval__number {
    font-size: 3rem;
    font-weight: var(--kit-font-weight-strong);
    font-variant-numeric: tabular-nums;
    line-height: 1.2;
  }
  .kit-approval__status--refused {
    color: var(--kit-color-error);
  }
  .kit-approval__time {
    font-variant-numeric: tabular-nums;
  }
  /* The renderer draws the code on its own light background: a code on a dark surface cannot be read. */
  .kit-approval__qr {
    flex: none;
    border-radius: var(--kit-radius-small);
  }
  .kit-approval__qr:focus {
    outline: none;
  }
  .kit-approval__open {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    min-height: var(--kit-control-height);
    padding: 0 var(--kit-space-4);
    border: var(--kit-border-width) solid var(--kit-color-accent);
    border-radius: var(--kit-radius);
    background: var(--kit-color-accent);
    color: var(--kit-color-accent-contrast);
    text-decoration: none;
  }
  .kit-approval__open:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  /* The code to scan needs a second screen: a phone gets the link instead, and so does a page without a renderer. */
  .kit-approval__wide {
    display: none;
  }
  .kit-approval--shown .kit-approval__wide {
    display: inline;
  }
  .kit-approval--shown .kit-approval__text .kit-approval__narrow {
    display: none;
  }
  @media (min-width: 40rem) and (pointer: fine), (min-width: 40rem) and (pointer: none) {
    .kit-approval--scan .kit-approval__wide {
      display: inline;
    }
    .kit-approval--scan .kit-approval__narrow {
      display: none;
    }
    .kit-approval--scan .kit-approval__code {
      flex-direction: row-reverse;
      align-items: center;
      gap: var(--kit-space-4);
    }
  }
</style>
