<script lang="ts">
  // A new private document: its slug, which files it under a kind, and its
  // first body. Markdown unless it is a page.
  import { Segmented } from '@tracon/ui/svelte';
  import { explain, ShareError } from './lib/api';
  import { call, DOC_KINDS, slugProblem, type DocFormat } from './lib/docs';
  import { bytes } from './lib/format';
  import { MAX_DOC_BYTES } from '../../src/shared/limits';

  let { space, spaceLabel, taken, oncreated, oncancel }: { space: string; spaceLabel: string; taken: string[]; oncreated: (slug: string) => void; oncancel: () => void } = $props();

  const formats: { value: DocFormat; label: string }[] = [
    { value: 'markdown', label: 'Markdown' },
    { value: 'html', label: 'HTML page' }
  ];

  let slug = $state('');
  let format = $state<DocFormat>('markdown');
  let body = $state('');
  let busy = $state(false);
  let error = $state<string | null>(null);

  const clean = $derived(slug.trim());
  const problem = $derived(slugProblem(clean, taken));
  const size = $derived(new TextEncoder().encode(body).byteLength);
  const ready = $derived(problem === null && body.trim() !== '' && size <= MAX_DOC_BYTES && !busy);

  async function create(event: SubmitEvent) {
    event.preventDefault();
    if (!ready) return;
    busy = true;
    error = null;
    try {
      // A write without a hash replaces whatever is there, an archived
      // document too, so look first.
      const there = await call(space, 'read', { slug: clean }).then(
        () => true,
        (e) => {
          if (e instanceof ShareError && e.status === 404) return false;
          throw e;
        }
      );
      if (there) {
        error = `${clean} is already a document here, perhaps an archived one.`;
        return;
      }
      await call(space, 'write', { slug: clean, body, format });
      oncreated(clean);
    } catch (e) {
      error = explain(e);
    } finally {
      busy = false;
    }
  }
</script>

<form class="new" onsubmit={create} aria-label="New document in {spaceLabel}">
  <div class="phead">
    <div class="h4">New document <b>in {spaceLabel}</b></div>
    <span class="grow"></span>
    <button class="lnk" type="button" onclick={oncancel}>Cancel</button>
  </div>

  {#if error}<div class="banner crit" role="alert">{error}</div>{/if}

  <div class="panel on-s1">
    <div class="fields">
      <label class="field grow">
        <span class="label">Slug</span>
        <!-- svelte-ignore a11y_autofocus -->
        <input class="input mono" type="text" maxlength="120" required autofocus autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="note-ideas" bind:value={slug} />
        <span class="hint">
          {#if problem}<span class="note crit">{problem}</span>{:else}Starts with its kind: {DOC_KINDS.map((k) => k.kind).join(', ')}. Anything else is filed as other.{/if}
        </span>
      </label>
      <div class="field">
        <span class="label">Format</span>
        <Segmented options={formats} value={format} label="Format" onchange={(f) => (format = f)} />
      </div>
    </div>
    <label class="field">
      <span class="label">{format === 'html' ? 'Page' : 'Text'} <span class="mono-text" class:crit={size > MAX_DOC_BYTES}>{bytes(size)} of {bytes(MAX_DOC_BYTES)}</span></span>
      <textarea class="input mono paste" rows="16" required spellcheck={format === 'markdown'} placeholder={format === 'html' ? 'One self-contained page: styles, scripts and images inline' : '# Title'} bind:value={body}></textarea>
      <span class="hint">{format === 'html' ? 'Its title is the page’s <title>. It can load nothing from elsewhere.' : 'Its title is the first # heading.'}</span>
    </label>
  </div>

  <div class="submit">
    <span class="hint">Private until you publish it.</span>
    <button class="btn p" type="submit" disabled={!ready}>{busy ? 'Creating…' : 'Create'}</button>
  </div>
</form>
