<script lang="ts">
  import './theme.css';
  import { tick, untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import { tabbables } from './focus.js';
  import { createSessionEndWatch, leftParts, type SessionEndReason, type SessionEndView, type SessionEndWatch } from '@tasselli/ui-core/session-end';
  import Button from './Button.svelte';
  import Icon from './Icon.svelte';
  import Notice from './Notice.svelte';
  import type { SessionEndNoticeProps } from './props.js';

  // Warns before the session ends and says when it is over. In the flow of the page: it covers nothing and never takes the
  // focus. Two live regions stay in the page, empty, and get the text of each stage once; the notice itself, which counts
  // the minutes, is not live. While a modal dialog is open the rest of the page is inert, so the notice moves into it.
  let { client: own, state: known, warnAtMs = [600_000, 120_000], signInHref, onSignIn, onEnd, holdForms = true, class: className }: SessionEndNoticeProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const client = $derived(own ?? ui.client);
  const thresholds = $derived(warnAtMs.join());
  let view = $state.raw<SessionEndView>({ stage: undefined, leftMs: 0, urgent: false, said: 0 });
  let watch: SessionEndWatch | undefined;
  let root = $state<HTMLElement>();
  let home = $state<HTMLElement>();
  let links = $state<HTMLElement>();
  let inDialog = $state(false);
  let polite = $state('');
  let assertive = $state('');
  let before: HTMLElement | undefined;
  // The last state the page handed over: the same object again says nothing new.
  let handed: SessionEndNoticeProps['state'];

  $effect(() => {
    const started = createSessionEndWatch(client, { warnAtMs: thresholds.split(',').map(Number), apiBase: ui.apiBase, forms: () => document.querySelectorAll('form'), onEnd: (reason) => untrack(() => onEnd?.({ reason })) }, (next) => {
      if (next.stage === undefined) {
        // The links go also when the notice stays to say that a form was not sent.
        if (!next.back || links?.contains(document.activeElement)) giveBack();
        if (!next.back) polite = assertive = '';
      }
      view = next;
    });
    untrack(() => {
      // Started again with a client, it asks instead: the client may have seen a newer sign-in than the page's data.
      if (!client || known !== handed) started.observe(known);
      handed = known;
    });
    watch = started;
    const stop = started.start();
    return () => {
      stop();
      watch = undefined;
    };
  });

  // New data of the page (another `state` prop), after the first.
  $effect(() => {
    const next = known;
    if (next === handed) return;
    handed = next;
    untrack(() => watch?.observe(next));
  });

  const endText = { time: 'kit.session_end.ended', signedOut: 'kit.session_end.signed_out', otherPerson: 'kit.session_end.other_person' } as const satisfies Record<SessionEndReason, string>;
  // Under another person the client of the page sends nothing, its sign-in included.
  const signInOnPage = $derived(view.stage === 'otherPerson' ? undefined : onSignIn);
  const shown = $derived(view.stage !== undefined || !!view.back);
  const stageText = $derived(view.stage === undefined ? '' : typeof view.stage === 'number' ? ui.t('kit.session_end.warning', { time: time(view.leftMs) }) : ui.t(endText[view.stage]));

  const text = $derived([view.back ? ui.t('kit.session_end.back') : '', stageText].filter(Boolean).join(' '));

  function time(ms: number): string {
    const { hours, minutes } = leftParts(ms);
    if (hours === 0 && minutes === 0) return ui.t('kit.session_end.less_than_minute');
    const inHours = hours === 1 ? ui.t('kit.session_end.hour_one', { count: 1 }) : ui.t('kit.session_end.hour_other', { count: hours });
    const inMinutes = minutes === 1 ? ui.t('kit.session_end.minute_one', { count: 1 }) : ui.t('kit.session_end.minute_other', { count: minutes });
    if (hours === 0) return inMinutes;
    return minutes === 0 ? inHours : ui.t('kit.session_end.hours_minutes', { hours: inHours, minutes: inMinutes });
  }

  // Said once for each stage, a moment after the regions are where they will be read. Emptied again: a person who reads
  // the page must not find the text twice, the second time with an old number.
  const said = $derived(view.said);
  $effect(() => {
    if (said === 0) return;
    let clear: ReturnType<typeof setTimeout> | undefined;
    const speak = setTimeout(() => {
      if (!shown) return;
      if (view.urgent) assertive = text;
      else polite = text;
      clear = setTimeout(() => (polite = assertive = ''), 10_000);
    }, 150);
    return () => {
      clearTimeout(speak);
      clearTimeout(clear);
      polite = assertive = '';
    };
  });

  // The modal dialog on top, or undefined. The focus is in it; without the focus, the last one in the page.
  function modal(): HTMLElement | undefined {
    const open = [...document.querySelectorAll<HTMLElement>('dialog[open]')].filter(isModal);
    return open.findLast((dialog) => dialog.contains(document.activeElement)) ?? open.at(-1);
  }

  function isModal(dialog: HTMLElement): boolean {
    try {
      return dialog.matches(':modal');
    } catch {
      return false;
    }
  }

  // The body of the dialog the notice is in, whose height it keeps.
  let held: HTMLElement | undefined;
  const heldHeight = 160;

  function place() {
    if (!root || !home) return;
    const dialog = modal();
    const inside = !!dialog && !dialog.contains(home);
    if (inside ? root.closest('dialog') === dialog : root.parentElement === home) return;
    if (polite || assertive) {
      // A region that is put somewhere with its text in it would say it again: empty first, then moved.
      polite = assertive = '';
      void tick().then(place);
      return;
    }
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const own = !!active && root.contains(active);
    release();
    if (inside) {
      const body = dialog.querySelector<HTMLElement>(':scope > [data-kit-body]');
      const looked = !!active && !own && active !== dialog && dialog.contains(active) && (!body?.contains(active) || overlaps(active, body));
      if (body) {
        // The notice takes its room from the dialog, which then scrolls, and leaves the body enough to read and write in.
        held = body;
        body.style.minHeight = `${Math.min(body.clientHeight, heldHeight)}px`;
        body.before(root);
      } else dialog.prepend(root);
      // What has the focus stays in view (WCAG 2.4.11), unless the person had scrolled away from it.
      if (looked) void tick().then(() => document.activeElement === active && active.scrollIntoView({ block: 'nearest' }));
    } else home.append(root);
    inDialog = inside;
    if (own) active.focus();
  }

  function release() {
    if (held) held.style.minHeight = '';
    held = undefined;
  }

  function overlaps(item: HTMLElement, box: HTMLElement): boolean {
    const [one, other] = [item.getBoundingClientRect(), box.getBoundingClientRect()];
    return one.bottom > other.top && one.top < other.bottom;
  }

  $effect(() => {
    if (!shown || !root || !home) return;
    const [moved, outer] = [root, home];
    untrack(place);
    const dialogs = new MutationObserver(place);
    dialogs.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    return () => {
      dialogs.disconnect();
      // Also when the component goes away: its own element is out of the page then, and takes this one out of the dialog.
      // Only then: put again where it is, a region would say its text again.
      if (moved.parentElement !== outer) outer.append(moved);
      release();
      inDialog = false;
    };
  });

  // A form the browser itself would post leaves the page, and what was typed is lost at the sign-in. It is the last to
  // hear of the event: a form that a script handles has been taken from the browser by then, and is left alone. A form kept
  // here is never sent later by itself: the person sends it again.
  function submit(event: SubmitEvent) {
    if (event.defaultPrevented || !(event.target instanceof HTMLFormElement) || !watch?.holds(event.target) || !leaves(event.target, event.submitter)) return;
    event.preventDefault();
    watch.hold(event.target);
    void tick().then(() => root?.scrollIntoView({ block: 'nearest' }));
  }

  function leaves(form: HTMLFormElement, by: HTMLElement | null): boolean {
    // Attributes, not properties: a field named `action` or `method` hides the property of the form.
    const of = (name: string) => by?.getAttribute(`form${name}`) ?? form.getAttribute(name) ?? '';
    if (of('method').toLowerCase() !== 'post' || form.closest('[data-kit-after-end]') || by?.closest('[data-kit-after-end]')) return false;
    if (!['', '_self', '_parent', '_top'].includes(of('target').toLowerCase())) return false;
    try {
      const to = new URL(of('action') || location.href, document.baseURI);
      const signIn = signInHref ? new URL(signInHref, document.baseURI) : undefined;
      return to.origin === location.origin && !(signIn?.origin === to.origin && signIn.pathname === to.pathname);
    } catch {
      return false;
    }
  }

  $effect(() => {
    if (!holdForms) return;
    // Whose a form is has to be known before the page has another person: from the first thing written in it.
    const formOf = ({ target }: Event) => (target instanceof Element ? ((target as HTMLInputElement).form ?? target.closest('form')) : null);
    const input = (event: Event) => {
      const form = formOf(event);
      if (form) watch?.wrote(form);
    };
    const reset = (event: Event) => {
      if (event.target instanceof HTMLFormElement && !event.defaultPrevented) watch?.emptied(event.target);
    };
    window.addEventListener('submit', submit);
    window.addEventListener('input', input, true);
    window.addEventListener('reset', reset);
    return () => {
      window.removeEventListener('submit', submit);
      window.removeEventListener('input', input, true);
      window.removeEventListener('reset', reset);
    };
  });

  function focusin(event: FocusEvent) {
    const from = event.relatedTarget;
    if (from instanceof HTMLElement && !root?.contains(from)) before = from;
  }

  // The notice goes: focus that was in it returns to where the person came from, or, when it was the first thing they came
  // to, goes to what follows it.
  function giveBack() {
    const notice = root;
    if (notice?.contains(document.activeElement)) {
      if (before?.isConnected) before.focus();
      if (notice.contains(document.activeElement)) {
        const others = tabbables(notice.closest('dialog') ?? document).filter((item) => !notice.contains(item));
        (others.find((item) => notice.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING) ?? others.at(-1))?.focus();
      }
    }
    before = undefined;
  }
</script>

<!-- The outer element stays where the page put it; the inner one moves. -->
<div bind:this={home}>
  <div bind:this={root} class={['kit-session-end', shown && inDialog && 'kit-session-end--dialog', className]} onfocusin={focusin} data-session-end>
    <span class="kit-session-end__live" role="status">{polite}</span>
    <span class="kit-session-end__live" role="alert">{assertive}</span>
    {#if shown}
      <section aria-label={ui.t('kit.session_end.region')}>
        <Notice kind="warning" live={false}>
          {#snippet children()}
            <span class="kit-session-end__text">{text}</span>
            {#if view.stage !== undefined && (signInHref || signInOnPage)}
              <span bind:this={links} class="kit-session-end__actions">
                {#if signInHref}<a class="kit-session-end__link" href={signInHref} target="_blank" rel="noopener">{ui.t('kit.session_end.sign_in_tab')}</a>{/if}
                {#if signInOnPage}<Button small onclick={() => signInOnPage?.()}>{ui.t('kit.session_end.sign_in')}</Button>
                {:else if signInHref}<a class="kit-session-end__link" href={signInHref} aria-describedby="{id}-here">{ui.t('kit.session_end.sign_in_here')}</a>{/if}
              </span>
              {#if signInHref && !signInOnPage}<span id="{id}-here" class="kit-session-end__hint">{ui.t('kit.session_end.sign_in_here_hint')}</span>{/if}
            {/if}
          {/snippet}
          {#snippet actions()}<Button small class="kit-session-end__close" aria-label={ui.t('kit.session_end.close')} onclick={() => watch?.dismiss()}><Icon name="close" /></Button>{/snippet}
        </Notice>
      </section>
    {/if}
  </div>
</div>

<style>
  .kit-session-end {
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
  }
  .kit-session-end--dialog {
    padding: var(--kit-space-3) var(--kit-space-5) 0;
  }
  .kit-session-end__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--kit-space-2) var(--kit-space-4);
    margin-block-start: var(--kit-space-2);
  }
  .kit-session-end__link {
    display: inline-flex;
    align-items: center;
    min-height: 1.5rem;
    color: inherit;
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-session-end__link:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
    border-radius: var(--kit-radius-small);
  }
  .kit-session-end__hint {
    display: block;
    font-size: var(--kit-font-size-small);
  }
  :global(.kit-session-end__close) {
    min-width: 2rem;
    padding: 0;
  }
  .kit-session-end__live {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
