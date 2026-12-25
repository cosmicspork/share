<script lang="ts">
  import { Empty, LoadGate, Row, Segmented, SideButton } from '@tracon/ui/svelte';
  import { framed } from '@tracon/ui';
  import { onMount } from 'svelte';
  import Fab from './Fab.svelte';
  import ItemEditor from './ItemEditor.svelte';
  import NewItem, { type Prefill } from './NewItem.svelte';
  import Waiting from './Waiting.svelte';
  import { explain, share, type Item, type Kind, type PendingWrite } from './lib/api';
  import { copy } from './lib/copy';
  import { bytes, count, fromNow } from './lib/format';
  import { sharedUrl } from './lib/shared-in';

  type Filter = Kind | 'all';
  type Notice = { tone: 'ok' | 'crit' | ''; text: string; url?: string };

  const filters: { value: Filter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'bundle', label: 'Bundles' },
    { value: 'paste', label: 'Pastes' },
    { value: 'link', label: 'Links' }
  ];

  let status = $state({ loaded: false, error: null as string | null });
  let retrying = $state(false);
  let items = $state<Item[]>([]);
  let waiting = $state<PendingWrite[]>([]);
  let filter = $state<Filter>('all');
  let query = $state('');
  let openSlug = $state<string | null>(null);
  let creating = $state<{ kind: Kind; prefill: Prefill } | null>(null);
  let notice = $state<Notice | null>(null);

  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return items.filter(
      (i) =>
        (filter === 'all' || i.kind === filter) &&
        (q === '' || [i.slug, i.title ?? '', i.target ?? ''].some((s) => s.toLowerCase().includes(q)))
    );
  });
  // The content host is not the page's own; an item's URL is the only place it is said.
  const host = $derived(items[0] ? new URL(items[0].url).host : '');

  async function load() {
    try {
      // Inside Tracon the page calls with a service token, which cannot
      // approve a write, so what waits is shown only on the admin host.
      [items, waiting] = await Promise.all([share.list(), framed ? [] : share.pending()]);
      status = { loaded: true, error: null };
    } catch (e) {
      status = { loaded: status.loaded, error: explain(e) };
    }
  }

  async function retry() {
    retrying = true;
    await load();
    retrying = false;
  }

  onMount(() => {
    void load();
    // Opened from another app's share sheet (the manifest's share_target).
    if (!framed) {
      const url = sharedUrl(window.location.search);
      if (url) {
        creating = { kind: 'link', prefill: { url } };
        window.history.replaceState(null, '', window.location.pathname);
      }
    }
  });

  function about(item: Item): string {
    return item.kind === 'link' ? (item.target ?? '') : (item.title ?? '');
  }

  function detail(item: Item): string {
    if (item.kind === 'bundle') {
      return `${count(item.file_count, 'file')} · ${bytes(item.size)}${item.sandbox ? '' : ' · no sandbox'}`;
    }
    if (item.kind === 'paste') return `${(item.content_type ?? 'text/plain').replace(/^text\/(x-)?/, '')} · ${bytes(item.size)}`;
    return '';
  }

  function expires(item: Item): string {
    if (item.expires_at === null) return '';
    if (item.expired) return 'expired';
    return `expires ${fromNow(new Date(item.expires_at))}`;
  }

  /** Say something happened to a URL, with it copied when the browser allows. */
  async function announce(lead: string, url: string, warning: string | null = null) {
    const copied = await copy(url);
    notice = warning
      ? { tone: 'crit', text: `${lead}, but check it: ${warning}`, url }
      : copied
        ? { tone: 'ok', text: `${lead} and copied`, url }
        : { tone: 'ok', text: `${lead}. Copy it from here:`, url };
  }

  function created(item: Item, warning: string | null) {
    creating = null;
    openSlug = null;
    void announce(item.kind === 'bundle' ? 'Published' : 'Created', item.url, warning);
    void load();
  }

  function saved(item: Item) {
    items = items.map((i) => (i.slug === item.slug ? item : i));
    openSlug = null;
    notice = { tone: 'ok', text: `Saved /${item.slug}` };
    void load();
  }

  function deleted(item: Item) {
    items = items.filter((i) => i.slug !== item.slug);
    openSlug = null;
    notice = { tone: 'ok', text: `Deleted /${item.slug}` };
  }

  function decided(write: PendingWrite, result: Item | { deleted: string } | null) {
    waiting = waiting.filter((w) => w.id !== write.id);
    if (result === null) notice = { tone: 'ok', text: 'Discarded. Nothing was changed.' };
    else if ('deleted' in result) notice = { tone: 'ok', text: `Deleted /${result.deleted}` };
    else void announce(write.tool === 'update' ? 'Updated' : 'Published', result.url);
    if (result !== null) void load();
  }

  function start(kind: Kind, prefill: Prefill = {}) {
    notice = null;
    creating = { kind, prefill };
    window.scrollTo(0, 0);
  }
</script>

<main>
  {#if notice}
    <div class="banner {notice.tone}" role={notice.tone === 'crit' ? 'alert' : 'status'}>
      {notice.text}
      {#if notice.url}
        <!-- Selected on focus, so it can be copied by hand where the clipboard is refused. -->
        <input class="input mono copied" type="text" readonly aria-label="The URL" value={notice.url} onfocus={(e) => e.currentTarget.select()} />
      {/if}
      <button class="lnk" type="button" onclick={() => (notice = null)}>Dismiss</button>
    </div>
  {/if}

  {#if creating}
    {#key creating}
      <NewItem
        kind={creating.kind}
        onkind={(kind) => creating && (creating = { ...creating, kind })}
        {items}
        {host}
        prefill={creating.prefill}
        oncreated={created}
        oncancel={() => (creating = null)}
        onerror={(text) => (notice = { tone: 'crit', text })}
      />
    {/key}
  {:else}
    <div class="phead">
      <div class="h4">
        {#if !framed}share{:else}Items{/if}
        <b>{host ? `${host} · ` : ''}{shown.length === items.length ? count(items.length, 'item') : `${shown.length} of ${count(items.length, 'item')}`}</b>
      </div>
      <span class="grow"></span>
      <!-- Framed, Tracon's navigation mark takes the corner the floating + sits in,
           so "New" is the way to make something at every width. -->
      <button class="btn p" class:wide-only={!framed} type="button" onclick={() => start('bundle')}>New</button>
    </div>

    <div class="toolbar filters">
      <Segmented options={filters} value={filter} label="Kind" onchange={(f) => (filter = f)} />
      <input class="input grow" type="search" placeholder="Filter by slug, title or target" aria-label="Filter by slug, title or target" bind:value={query} />
    </div>

    {#if waiting.length > 0}
      <Waiting
        writes={waiting}
        ondone={decided}
        onerror={(text, gone) => {
          notice = { tone: 'crit', text };
          if (gone) void load();
        }}
      />
    {/if}

    <LoadGate {status} what="items" onretry={retry} {retrying}>
      {#if items.length === 0}
        <Empty>
          Nothing published yet.
          {#snippet action()}<button class="lnk" type="button" onclick={() => start('link')}>Create a link</button>{/snippet}
        </Empty>
      {:else if shown.length === 0}
        <Empty>Nothing matches.</Empty>
      {:else}
        <div class="list">
          {#each shown as item (item.slug)}
            <div class="entry" class:open={openSlug === item.slug}>
              <Row onclick={() => (openSlug = openSlug === item.slug ? null : item.slug)} expanded={openSlug === item.slug}>
                <span class="item">
                  <span class="tag kind">{item.kind}</span>
                  <span class="slug">/{item.slug}</span>
                  <span class="about">{about(item)}</span>
                  <span class="detail">{detail(item)}</span>
                  <span class="expires" class:crit={item.expired} class:set={item.expires_at !== null && !item.expired}>{expires(item)}</span>
                </span>
                {#snippet actions()}
                  <SideButton label="Copy the URL of {item.slug}" onclick={() => announce(`/${item.slug}`, item.url)}>copy</SideButton>
                  {#if !framed}
                    <a class="side" href={item.url} target="_blank" rel="noreferrer" aria-label="Open {item.slug} in a new tab">open</a>
                  {/if}
                {/snippet}
              </Row>
              {#if openSlug === item.slug}
                <ItemEditor
                  {item}
                  onsaved={saved}
                  ondeleted={deleted}
                  onreplace={(i) => start('bundle', { slug: i.slug, title: i.title ?? '', replace: true })}
                  onerror={(text) => (notice = { tone: 'crit', text })}
                />
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </LoadGate>

    {#if !framed}<Fab onpick={(kind) => start(kind)} />{/if}
  {/if}
</main>
