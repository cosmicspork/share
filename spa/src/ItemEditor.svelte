<script lang="ts">
  // What can be changed about a published item without publishing it again:
  // its title, when it expires and, for a bundle, whether it is sandboxed.
  import { Toggle } from '@tracon/ui/svelte';
  import ExpiryField from './ExpiryField.svelte';
  import { explain, share, type Item } from './lib/api';
  import { fromItem, payload, resolve, type Expiry } from './lib/expiry';
  import { day } from './lib/format';

  let {
    item,
    onsaved,
    ondeleted,
    onreplace,
    onerror
  }: {
    item: Item;
    onsaved: (item: Item) => void;
    ondeleted: (item: Item) => void;
    /** Publish new files to this bundle's slug. */
    onreplace: (item: Item) => void;
    onerror: (message: string) => void;
  } = $props();

  // The form starts from the item as it was when the panel opened.
  // svelte-ignore state_referenced_locally
  let title = $state(item.title ?? '');
  // svelte-ignore state_referenced_locally
  let expiry = $state<Expiry>(fromItem(item.expires_at));
  // svelte-ignore state_referenced_locally
  let sandbox = $state(item.sandbox ?? true);
  let expiryTouched = $state(false);
  let confirming = $state(false);
  let busy = $state(false);

  const titleChanged = $derived(title.trim() !== (item.title ?? ''));
  const sandboxChanged = $derived(item.kind === 'bundle' && sandbox !== item.sandbox);
  const expiryResolved = $derived(resolve(expiry));
  const expiryBad = $derived(expiryTouched && expiryResolved !== null && 'error' in expiryResolved);
  const dirty = $derived(titleChanged || sandboxChanged || expiryTouched);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!dirty || expiryBad || busy) return;
    busy = true;
    try {
      const changes: Parameters<typeof share.patch>[1] = {};
      if (titleChanged) changes.title = title.trim() === '' ? null : title.trim();
      if (sandboxChanged) changes.sandbox = sandbox;
      if (expiryTouched) Object.assign(changes, payload(expiry, true));
      onsaved(await share.patch(item.slug, changes));
    } catch (e) {
      onerror(explain(e));
    } finally {
      busy = false;
    }
  }

  async function remove() {
    busy = true;
    try {
      await share.remove(item.slug);
      ondeleted(item);
    } catch (e) {
      onerror(explain(e));
      busy = false;
    }
  }
</script>

<form class="panel on-s1 editor" onsubmit={save} aria-label="Edit {item.slug}">
  <div class="fields">
    <label class="field grow">
      <span class="label">Title</span>
      <input class="input" type="text" maxlength="200" bind:value={title} placeholder={item.kind === 'link' ? 'Optional' : item.slug} />
    </label>
    <div class="grow2">
      <ExpiryField
        id="edit-{item.slug}"
        value={expiry}
        onchange={(next) => {
          expiry = next;
          expiryTouched = true;
        }}
      />
    </div>
  </div>

  {#if item.kind === 'bundle'}
    <Toggle
      checked={sandbox}
      title="Sandboxed"
      hint="Scripts run with an opaque origin: no localStorage, cookies or same-origin fetch. Turn off only for pages you wrote."
      onchange={(checked) => (sandbox = checked)}
    />
  {/if}

  {#if confirming}
    <div class="confirm tone-crit" role="alertdialog" aria-label="Delete {item.slug}">
      <span>Delete <b class="mono-text">/{item.slug}</b>? Its URL stops working at once and this cannot be undone.</span>
      <span class="spacer"></span>
      <button class="lnk" type="button" onclick={() => (confirming = false)} disabled={busy}>Keep it</button>
      <button class="btn d" type="button" onclick={remove} disabled={busy}>Delete</button>
    </div>
  {:else}
    <div class="foot">
      <span class="mono-text dim">created {day(item.created_at)} · updated {day(item.updated_at)}</span>
      <span class="spacer"></span>
      {#if item.kind === 'bundle'}
        <button class="lnk" type="button" onclick={() => onreplace(item)}>Replace files</button>
      {/if}
      <button class="lnk d" type="button" onclick={() => (confirming = true)}>Delete</button>
      <button class="btn p" type="submit" disabled={!dirty || expiryBad || busy}>{busy ? 'Saving…' : 'Save'}</button>
    </div>
  {/if}
</form>
