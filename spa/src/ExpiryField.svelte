<script lang="ts">
  // When the item stops being served: never, a preset, or Custom, which takes
  // a duration or a date and shows the moment it comes to before it is sent.
  import { Segmented } from '@tracon/ui/svelte';
  import { PRESETS, resolve, type Choice, type Expiry } from './lib/expiry';
  import { fromNow, moment } from './lib/format';

  let { value, onchange, id }: { value: Expiry; onchange: (value: Expiry) => void; id: string } = $props();

  const options: { value: Choice; label: string }[] = [
    { value: 'never', label: 'Never' },
    ...PRESETS.map((p) => ({ value: p, label: p })),
    { value: 'custom', label: 'Custom' }
  ];
  const resolved = $derived(resolve(value));
</script>

<div class="field">
  <span class="label" id="{id}-label">Expires</span>
  <div class="expiry">
    <Segmented {options} value={value.choice} label="Expires" onchange={(choice) => onchange({ ...value, choice })} />
    {#if value.choice === 'custom'}
      <input
        class="input mono"
        type="text"
        aria-label="Custom expiry: a duration or a date"
        aria-describedby="{id}-hint"
        placeholder="36h, 2w or 2026-12-11 09:00"
        autocapitalize="off"
        autocomplete="off"
        spellcheck="false"
        value={value.custom}
        oninput={(e) => onchange({ ...value, custom: e.currentTarget.value })}
      />
    {/if}
  </div>
  <span class="hint" id="{id}-hint" aria-live="polite">
    {#if resolved === null}
      Served until you delete it.
    {:else if 'error' in resolved}
      <span class="note" class:crit={value.custom.trim() !== ''}>{resolved.error}</span>
    {:else}
      <span class="note ok mono-text">{moment(resolved.at)}</span>, {fromNow(resolved.at)}. After that the slug answers 410.
    {/if}
  </span>
</div>
