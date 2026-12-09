<script lang="ts">
  // Publish something: a bundle (a folder or one .html file, checked here
  // before any of it is sent), a paste or a link.
  import { Segmented, Toggle } from '@tracon/ui/svelte';
  import ExpiryField from './ExpiryField.svelte';
  import { explain, share, type CommonOptions, type Item, type Kind } from './lib/api';
  import { fileProblem, fromDrop, fromInput, slugFrom, type Plan } from './lib/bundle';
  import { payload, resolve, type Expiry } from './lib/expiry';
  import { bytes, count } from './lib/format';
  import { isReservedSlug, SLUG_RE } from '../../src/shared/slugs';
  import { MAX_PASTE_BYTES } from '../../src/shared/limits';

  export interface Prefill {
    url?: string;
    slug?: string;
    title?: string;
    replace?: boolean;
    /** The link came from another app's share sheet. */
    shared?: boolean;
  }

  let {
    kind,
    onkind,
    items,
    host,
    prefill = {},
    oncreated,
    oncancel,
    onerror
  }: {
    kind: Kind;
    onkind: (kind: Kind) => void;
    /** What is published now, to say when a slug is taken. */
    items: Item[];
    /** The content host, shown before the slug. */
    host: string;
    prefill?: Prefill;
    oncreated: (item: Item, warning: string | null) => void;
    oncancel: () => void;
    onerror: (message: string) => void;
  } = $props();

  const kinds: { value: Kind; label: string }[] = [
    { value: 'bundle', label: 'Bundle' },
    { value: 'paste', label: 'Paste' },
    { value: 'link', label: 'Link' }
  ];
  const pasteTypes = [
    { value: 'text/plain', label: 'Text' },
    { value: 'text/markdown', label: 'Markdown' }
  ];
  const LISTED = 8;

  // The form starts from what it was opened with.
  // svelte-ignore state_referenced_locally
  let slug = $state(prefill.slug ?? '');
  // svelte-ignore state_referenced_locally
  let title = $state(prefill.title ?? '');
  // svelte-ignore state_referenced_locally
  let replace = $state(prefill.replace ?? false);
  // svelte-ignore state_referenced_locally
  let url = $state(prefill.url ?? '');
  let expiry = $state<Expiry>({ choice: 'never', custom: '' });
  let content = $state('');
  let pasteType = $state('text/plain');
  let sandbox = $state(true);
  let bundle = $state<Plan<File> | null>(null);
  let showAll = $state(false);
  let over = $state(false);
  let busy = $state(false);
  let progress = $state('');
  let folderInput: HTMLInputElement | undefined = $state();
  let fileInput: HTMLInputElement | undefined = $state();

  const wanted = $derived(slug.trim());
  const slugError = $derived(
    wanted === ''
      ? null
      : !SLUG_RE.test(wanted)
        ? 'Lowercase letters, digits and hyphens, starting with a letter or digit, at most 63.'
        : isReservedSlug(wanted)
          ? `"${wanted}" is reserved.`
          : null
  );
  // An expired item still holds its slug until the daily sweep removes it.
  const taken = $derived(items.find((i) => i.slug === wanted) ?? null);
  const expiryResolved = $derived(resolve(expiry));
  const expiryBad = $derived(expiryResolved !== null && 'error' in expiryResolved);
  const pasteSize = $derived(new TextEncoder().encode(content).length);
  const urlBad = $derived.by(() => {
    if (url.trim() === '') return false;
    try {
      return !/^https?:$/.test(new URL(url.trim()).protocol);
    } catch {
      return true;
    }
  });
  const ready = $derived(
    !busy &&
      slugError === null &&
      !expiryBad &&
      (taken === null || replace) &&
      (kind === 'link'
        ? url.trim() !== '' && !urlBad
        : kind === 'paste'
          ? content !== '' && pasteSize <= MAX_PASTE_BYTES
          : bundle !== null && bundle.ok)
  );
  const action = $derived(
    kind === 'link'
      ? 'Create link'
      : kind === 'paste'
        ? 'Create paste'
        : bundle
          ? `Publish ${count(bundle.files.length, 'file')}${wanted ? ` to /${wanted}` : ''}`
          : 'Publish bundle'
  );

  function take(plan: Plan<File>) {
    bundle = plan;
    showAll = false;
    if (slug.trim() === '') slug = slugFrom(plan.name);
  }

  async function drop(event: DragEvent) {
    event.preventDefault();
    over = false;
    if (!event.dataTransfer) return;
    try {
      take(await fromDrop(event.dataTransfer));
    } catch (e) {
      onerror(`Could not read what was dropped: ${explain(e)}`);
    }
  }

  function picked(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (input.files && input.files.length > 0) take(fromInput(input.files));
    input.value = '';
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!ready) return;
    busy = true;
    progress = '';
    try {
      const common: CommonOptions = {
        slug: wanted || undefined,
        title: title.trim() || undefined,
        replace: (taken !== null && replace) || undefined,
        ...(payload(expiry, false) as Pick<CommonOptions, 'expires_in' | 'expires_at'>)
      };
      if (kind === 'link') {
        oncreated(await share.createLink({ ...common, title: undefined, url: url.trim() }), null);
      } else if (kind === 'paste') {
        oncreated(await share.createPaste({ ...common, content, content_type: pasteType }), null);
      } else if (bundle) {
        const sent = bundle;
        progress = `Uploading 0 of ${sent.files.length}`;
        const item = await share.publishBundle(
          sent.files.map((f) => ({ path: f.path, body: f.file })),
          { ...common, sandbox },
          { onUploaded: (done, total) => (progress = done < total ? `Uploading ${done} of ${total}` : 'Committing') }
        );
        // The commit counts what reached storage, not what was meant to.
        const short =
          item.file_count !== sent.files.length || item.size !== sent.total
            ? `The server holds ${count(item.file_count, 'file')} (${bytes(item.size)}), not the ${sent.files.length} (${bytes(sent.total)}) sent.`
            : null;
        oncreated(item, short);
      }
    } catch (e) {
      onerror(explain(e));
    } finally {
      busy = false;
      progress = '';
    }
  }
</script>

<form class="new" onsubmit={submit}>
  <div class="phead">
    <div class="h4">New</div>
    <span class="grow"></span>
    <button class="lnk" type="button" onclick={oncancel}>Cancel</button>
  </div>

  <Segmented options={kinds} value={kind} label="Kind" onchange={onkind} />

  {#if kind === 'link'}
    {#if prefill.shared}
      <div class="banner ok" role="status">Filled in from the share sheet</div>
    {/if}
    <div class="panel on-s1">
      <label class="field">
        <span class="label">Target URL</span>
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="input mono"
          type="url"
          inputmode="url"
          required
          maxlength="2048"
          placeholder="https://example.com/a/long/url"
          autocapitalize="off"
          autocomplete="off"
          spellcheck="false"
          autofocus={!prefill.url}
          bind:value={url}
        />
        {#if urlBad}<span class="hint note crit">An http or https address.</span>{/if}
      </label>
    </div>
  {:else if kind === 'paste'}
    <div class="panel on-s1">
      <label class="field">
        <span class="label">Text <span class="mono-text" class:crit={pasteSize > MAX_PASTE_BYTES}>{bytes(pasteSize)} of {bytes(MAX_PASTE_BYTES)}</span></span>
        <textarea class="input mono paste" rows="12" required spellcheck="false" placeholder="Text or markdown" bind:value={content}></textarea>
      </label>
      <div class="field">
        <span class="label">Type</span>
        <Segmented options={pasteTypes} value={pasteType} label="Type" onchange={(type) => (pasteType = type)} />
      </div>
    </div>
  {:else}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="panel on-s1 drop"
      class:over
      ondragover={(e) => {
        e.preventDefault();
        over = true;
      }}
      ondragleave={() => (over = false)}
      ondrop={drop}
    >
      <div class="drop-text">
        <b>Drop a folder, or a single .html file</b>
        <small>Dotfiles are skipped, the same as the CLI.</small>
      </div>
      <button class="btn" type="button" onclick={() => folderInput?.click()}>Choose folder</button>
      <button class="btn" type="button" onclick={() => fileInput?.click()}>Choose file</button>
      <input bind:this={folderInput} type="file" hidden webkitdirectory multiple onchange={picked} />
      <input bind:this={fileInput} type="file" hidden accept=".html,.htm,text/html" onchange={picked} />
    </div>

    {#if bundle}
      {@const shown = showAll ? bundle.files : bundle.files.slice(0, LISTED)}
      <div class="h4">
        Files <b>{bundle.name} · {count(bundle.files.length, 'file')} · {bytes(bundle.total)}</b>
        <span class="tr-aside"><button class="lnk" type="button" onclick={() => (bundle = null)}>Clear</button></span>
      </div>
      <ul class="files">
        {#each shown as file (file.path)}
          {@const problem = fileProblem(file)}
          <li class:bad={problem !== null}>
            <span class="chip" class:bad={problem !== null}></span>
            <span class="path">{file.path}</span>
            {#if problem}<span class="note crit">{problem}</span>{/if}
            <span class="size">{bytes(file.size)}</span>
          </li>
        {/each}
        {#each bundle.skipped as skipped (skipped.path)}
          <li class="skipped">
            <span class="chip off"></span>
            <span class="path">{skipped.path}</span>
            <span class="size">skipped, {skipped.reason}</span>
          </li>
        {/each}
      </ul>
      {#if bundle.files.length > LISTED}
        <button class="lnk more" type="button" onclick={() => (showAll = !showAll)}>
          {showAll ? 'Show fewer' : `Show ${bundle.files.length - LISTED} more ${bundle.files.length - LISTED === 1 ? 'file' : 'files'}`}
        </button>
      {/if}

      <div class="h4">Checks</div>
      <ul class="panel on-s1 checks" aria-label="Checks">
        {#each bundle.checks as check (check.id)}
          <li class="chip" class:bad={!check.ok}>{check.text}<span class="sr">{check.ok ? ', passes' : ', fails'}</span></li>
        {/each}
      </ul>
    {/if}
  {/if}

  {#if kind !== 'bundle' || bundle}
    <div class="h4">Details</div>
    <div class="panel on-s1">
      <div class="fields">
        <label class="field grow">
          <span class="label">Slug</span>
          <span class="slug-input">
            <span class="prefix">{host}/</span>
            <input
              class="input mono"
              type="text"
              maxlength="63"
              placeholder="random if empty"
              autocapitalize="off"
              autocomplete="off"
              spellcheck="false"
              bind:value={slug}
            />
          </span>
          {#if slugError}<span class="hint note crit">{slugError}</span>{/if}
        </label>
        {#if kind !== 'link'}
          <label class="field grow">
            <span class="label">Title</span>
            <input class="input" type="text" maxlength="200" placeholder="Optional" bind:value={title} />
          </label>
        {/if}
      </div>
      <ExpiryField id="new" value={expiry} onchange={(next) => (expiry = next)} />
      {#if kind === 'bundle'}
        <Toggle
          checked={sandbox}
          title="Sandboxed"
          hint="Opaque origin: no localStorage, cookies or same-origin fetch. Turn off only for pages you wrote."
          onchange={(checked) => (sandbox = checked)}
        />
      {/if}
    </div>

    {#if taken}
      <div class="banner" role="status">
        <b>/{taken.slug} already exists{taken.expired ? ' (expired, not yet removed)' : ''}.</b>
        Publishing overwrites the {taken.kind} there in full, title and expiry included.
        <label class="check"><input class="ck" type="checkbox" bind:checked={replace} /> Replace the existing {taken.kind}</label>
      </div>
    {/if}

    <div class="submit">
      <span class="hint" aria-live="polite">
        {#if progress}
          {progress}
        {:else if kind === 'bundle'}
          Uploads to a draft, then the server checks it again and switches the slug. Readers see the old bundle until then, never a mixture.
        {/if}
      </span>
      <button class="btn p" type="submit" disabled={!ready}>{busy ? 'Working…' : action}</button>
    </div>
  {/if}
</form>
