<script lang="ts">
  // The phone's way to make something: a + in the thumb's corner that opens
  // three choices. They sit in a tight cluster inside the thumb's sweep from
  // the +, not spread to the screen's edges. The most used on a phone (a
  // link) is on the diagonal, the easiest reach, and the rarest (a bundle)
  // takes the low slot under the thumb.
  import type { Kind } from './lib/api';

  let { onpick }: { onpick: (kind: Kind) => void } = $props();

  let open = $state(false);
  let fab: HTMLButtonElement | undefined = $state();

  // Offsets from the + in px: x to the left, y up; lx, ly centre the label.
  const petals: { kind: Kind; x: number; y: number; lx: number; ly: number }[] = [
    { kind: 'paste', x: 21, y: 98, lx: 21, ly: 138 },
    { kind: 'link', x: 71, y: 71, lx: 114, ly: 114 },
    { kind: 'bundle', x: 98, y: 21, lx: 162, ly: 21 }
  ];

  const LABELS: Record<Kind, string> = { paste: 'Paste', link: 'Link', bundle: 'Bundle' };
  function pick(kind: Kind) {
    open = false;
    onpick(kind);
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !open) return;
    open = false;
    fab?.focus();
  }
</script>

<svelte:window {onkeydown} />

<div class="layer" class:open>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <!-- Only a way to dismiss; Escape is the keyboard's, and the petals are buttons. -->
  <div class="scrim" aria-hidden="true" onclick={() => (open = false)}></div>

  <div inert={!open}>
    {#each petals as p, i (p.kind)}
      <span class="label" aria-hidden="true" style="--lx: {-p.lx}px; --ly: {-p.ly}px; --d: {i * 22 + 40}ms">{LABELS[p.kind]}</span>
      <button
        type="button"
        class="petal"
        style="--tx: {-p.x}px; --ty: {-p.y}px; --d: {i * 22}ms"
        aria-label="New {p.kind}"
        onclick={() => pick(p.kind)}
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          {#if p.kind === 'link'}
            <path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5" /><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5" />
          {:else if p.kind === 'paste'}
            <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M9 13h6M9 17h6" />
          {:else}
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          {/if}
        </svg>
      </button>
    {/each}
  </div>

  <button bind:this={fab} type="button" class="fab" aria-label="New item" aria-expanded={open} onclick={() => (open = !open)}>
    <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
  </button>
</div>

<style>
  /* Tracon's tokens have no scrim, shadow or timing of their own. */
  .layer {
    --edge-x: max(22px, env(safe-area-inset-right));
    --edge-y: calc(26px + env(safe-area-inset-bottom));
    position: fixed;
    inset: 0;
    z-index: 50;
    pointer-events: none;
    display: none;
  }
  @media (max-width: 700px) {
    .layer {
      display: block;
    }
  }

  .scrim {
    position: absolute;
    inset: 0;
    background: color-mix(in srgb, var(--bg) 78%, transparent);
    opacity: 0;
    transition: opacity 180ms;
  }
  .open .scrim {
    opacity: 1;
    pointer-events: auto;
  }

  svg {
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .fab {
    position: absolute;
    right: var(--edge-x);
    bottom: var(--edge-y);
    width: 56px;
    height: 56px;
    border: 0;
    border-radius: 50%;
    background: var(--acc);
    color: var(--acc-ink);
    display: grid;
    place-items: center;
    cursor: pointer;
    pointer-events: auto;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
  }
  .fab svg {
    stroke-width: 2.2;
    transition: transform 200ms;
  }
  .open .fab svg {
    transform: rotate(45deg);
  }

  /* A petal's centre starts on the +'s centre: 4px in on each side. */
  .petal {
    position: absolute;
    right: calc(var(--edge-x) + 4px);
    bottom: calc(var(--edge-y) + 4px);
    width: 48px;
    height: 48px;
    border: 0;
    border-radius: 50%;
    background: var(--s3);
    color: var(--ink);
    display: grid;
    place-items: center;
    cursor: pointer;
    opacity: 0;
    transform: scale(0.4);
    transition:
      transform 220ms cubic-bezier(0.2, 0.9, 0.3, 1.15),
      opacity 140ms;
    transition-delay: var(--d);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
  }
  .open .petal {
    opacity: 1;
    pointer-events: auto;
    transform: translate(var(--tx), var(--ty)) scale(1);
  }

  /* Centred on its own point: half the + in, then half its own width back. */
  .label {
    position: absolute;
    right: calc(var(--edge-x) + 28px);
    bottom: calc(var(--edge-y) + 28px - 11px);
    padding: 2px 9px;
    border-radius: 12px;
    background: var(--s3);
    color: var(--ink);
    font: 12px var(--sans);
    white-space: nowrap;
    opacity: 0;
    transform: translate(calc(var(--lx) + 50%), var(--ly));
    transition: opacity 160ms;
    transition-delay: var(--d);
  }
  .open .label {
    opacity: 1;
  }
</style>
